import { useMemo } from 'react';
import { AppIcon } from '../../../../components/Icon';
import { Select } from '../../../../components/Select';
import type { BrushMask, DatasetInfo } from '../../../../api/types';
import { getClassColor } from '../../labelHelpers';
import { countRlePaintedPixels } from '../draft';
import type { LabelState, ShapeTarget } from '../types';

function brushPixelCount(brush: BrushMask): number | null {
  try {
    return countRlePaintedPixels(brush.mask.data, brush.mask.width, brush.mask.height);
  } catch {
    return null;
  }
}

function polygonAreaPixels(points: Array<[number, number]>, imgW: number, imgH: number): number | null {
  if (imgW <= 0 || imgH <= 0 || points.length < 3) return null;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum / 2) * imgW * imgH;
}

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
  imgRes,
  hiddenKeys,
  lockedKeys,
  selectedTarget,
  lockedByOther,
  clsLabelOf,
  onToggleHideAll,
  onToggleHidden,
  onToggleLocked,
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
  imgRes: { w: number; h: number };
  hiddenKeys: Set<string>;
  lockedKeys: Set<string>;
  selectedTarget: ShapeTarget | null;
  lockedByOther: boolean;
  clsLabelOf: (id: number) => string;
  onToggleHideAll: () => void;
  onToggleHidden: (key: string) => void;
  onToggleLocked: (key: string) => void;
  onSelectRow: (target: ShapeTarget) => void;
  onOpenShapePicker: (
    target: ShapeTarget,
    clientX: number,
    clientY: number,
    canEditActions: boolean,
  ) => void;
  onDuplicate: (target: ShapeTarget) => void;
  onDelete: (target: ShapeTarget) => void;
}) {
  const classes = dataset?.classes;
  const brushPixels = useMemo(() => {
    const map = new Map<string, number | null>();
    for (const b of draft.brush_masks) {
      if (b.id) map.set(b.id, brushPixelCount(b));
    }
    return map;
  }, [draft.brush_masks]);

  const rowKeyDown = (
    e: React.KeyboardEvent<HTMLDivElement>,
    target: ShapeTarget,
    regionLocked: boolean,
  ) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      // Keep row activation from bubbling to the global canvas shortcuts (Space would
      // otherwise also approve/advance the current item).
      e.preventDefault();
      e.stopPropagation();
      onSelectRow(target);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      // Consume delete keys even when the row is locked/read-only so the global handler
      // cannot delete a different selected region behind the focused row.
      e.preventDefault();
      e.stopPropagation();
      if (!lockedByOther && !regionLocked) onDelete(target);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-y-auto">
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
          <label
            className={`inline-flex items-center gap-1.5 text-[13px] ${
              lockedByOther
                ? 'text-[var(--text-3)] cursor-not-allowed'
                : 'text-[var(--text)] cursor-pointer'
            }`}
            title={lockedByOther ? '只读模式下不可修改自动保存设置' : undefined}
          >
            <input
              type="checkbox"
              className="accent-[var(--accent-solid)] disabled:cursor-not-allowed"
              checked={autoSave}
              disabled={lockedByOther}
              title={lockedByOther ? '只读模式下不可修改自动保存设置' : undefined}
              onChange={(e) => {
                if (lockedByOther) return;
                onAutoSaveChange(e.target.checked);
              }}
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
            aria-label={allHidden ? '显示全部标注' : '隐藏全部标注'}
          >
            {allHidden ? '全部显示' : '全部隐藏'}
          </button>
        )}
      </div>

      <div
        className="flex-1 overflow-y-auto p-2 space-y-1"
        role={shapesCount > 0 ? 'listbox' : undefined}
        aria-label={isSeg ? '分割区域列表' : '目标框列表'}
        aria-multiselectable="false"
      >
        {shapesCount === 0 ? (
          <div className="py-8 text-center text-[13px] text-[var(--ink-muted)]">
            {isSeg ? '在画布单击描绘多边形，或用画笔 (B) 涂抹区域' : '在画布拖拽即可绘制目标框'}
          </div>
        ) : isSeg ? (
          <>
            {draft.polygons.map((p, i) => {
              const target: ShapeTarget = { kind: 'polygon', id: p.id ?? `__poly_${i}` };
              const key = p.id ? `polygon:${p.id}` : `polygon:${i}`;
              const col = getClassColor(p.cls, classes);
              const isHidden = hiddenKeys.has(key);
              const isLocked = lockedKeys.has(key);
              const isSel = selectedTarget?.kind === 'polygon' && selectedTarget.id === p.id;
              const actionsDisabled = lockedByOther || isLocked;
              const area = polygonAreaPixels(p.points, imgRes.w, imgRes.h);
              return (
                <div
                  key={key}
                  role="option"
                  aria-selected={isSel}
                  aria-label={`多边形 ${i + 1}，${clsLabelOf(p.cls)}，${p.points.length} 个顶点${isLocked ? '，已锁定' : ''}${isHidden ? '，已隐藏' : ''}`}
                  tabIndex={0}
                  data-active={isSel ? 'true' : undefined}
                  onClick={() => onSelectRow(target)}
                  onKeyDown={(e) => rowKeyDown(e, target, isLocked)}
                  onDoubleClick={(e) => {
                    if (actionsDisabled || e.target !== e.currentTarget) return;
                    // Existing rows open the picker for an existing shape with edit actions enabled.
                    onOpenShapePicker(target, e.clientX, e.clientY, true);
                  }}
                  className={`intent-host flex items-center justify-between gap-2 px-2.5 py-2 rounded-[8px] text-[13px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)] ${
                    isSel ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]' : 'hover:bg-[var(--surface)]'
                  } ${isHidden ? 'opacity-45' : ''}`}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <button
                      type="button"
                      className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer shrink-0"
                      title={isHidden ? '显示' : '隐藏'}
                      aria-label={isHidden ? '显示该多边形' : '隐藏该多边形'}
                      aria-pressed={isHidden}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleHidden(key);
                      }}
                    >
                      <AppIcon name={isHidden ? 'eyeOff' : 'eye'} />
                    </button>
                    <button
                      type="button"
                      className={`shrink-0 cursor-pointer ${
                        isLocked ? 'text-[var(--warning)]' : 'text-[var(--text-2)] hover:text-[var(--text)]'
                      }`}
                      title={isLocked ? '解锁区域' : '锁定区域（禁止编辑/移动/删除）'}
                      aria-label={isLocked ? '解锁该多边形' : '锁定该多边形'}
                      aria-pressed={isLocked}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleLocked(key);
                      }}
                    >
                      <AppIcon name={isLocked ? 'lock' : 'unlock'} />
                    </button>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: col.tagBg }} />
                        <span
                          className="truncate font-medium"
                          title={`#${i + 1} ${clsLabelOf(p.cls)}`}
                        >
                          #{i + 1} {clsLabelOf(p.cls)}
                        </span>
                      </div>
                      <div
                        className="mt-0.5 flex items-center gap-1 text-[11px] text-[var(--ink-muted)] min-w-0"
                        title={`多边形 · ${p.points.length}点${area !== null ? ` · ${Math.round(area)}px²` : ''}`}
                      >
                        <AppIcon name="shapes" className="!w-3 !h-3 shrink-0" />
                        <span className="truncate">
                          多边形 · {p.points.length}点
                          {area !== null ? ` · ${Math.round(area)}px²` : ''}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="intent-actions flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                      title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '修改标签'}
                      aria-label="修改多边形标签"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (actionsDisabled) return;
                        onOpenShapePicker(target, e.clientX, e.clientY, false);
                      }}
                    >
                      <AppIcon name="pen" />
                    </button>
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                      title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '复制'}
                      aria-label="复制多边形"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (actionsDisabled) return;
                        onDuplicate(target);
                      }}
                    >
                      <AppIcon name="copy" />
                    </button>
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      className="p-1 text-[var(--danger)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                      title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '删除'}
                      aria-label="删除多边形"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (actionsDisabled) return;
                        onDelete(target);
                      }}
                    >
                      <AppIcon name="trash" />
                    </button>
                  </div>
                </div>
              );
            })}
            {draft.brush_masks.map((b, bi) => {
              const target: ShapeTarget = { kind: 'brush', id: b.id ?? `__brush_${bi}` };
              const key = b.id ? `brush:${b.id}` : `brush:${bi}`;
              const col = getClassColor(b.cls, classes);
              const isHidden = hiddenKeys.has(key);
              const isLocked = lockedKeys.has(key);
              const isSel = selectedTarget?.kind === 'brush' && selectedTarget.id === b.id;
              const actionsDisabled = lockedByOther || isLocked;
              const pixels = b.id ? brushPixels.get(b.id) : brushPixelCount(b);
              const order = draft.polygons.length + bi + 1;
              return (
                <div
                  key={key}
                  role="option"
                  aria-selected={isSel}
                  aria-label={`画笔区域 ${order}，${clsLabelOf(b.cls)}，${pixels ?? '未知'} 像素${isLocked ? '，已锁定' : ''}${isHidden ? '，已隐藏' : ''}`}
                  tabIndex={0}
                  data-active={isSel ? 'true' : undefined}
                  onClick={() => onSelectRow(target)}
                  onKeyDown={(e) => rowKeyDown(e, target, isLocked)}
                  onDoubleClick={(e) => {
                    if (actionsDisabled || e.target !== e.currentTarget) return;
                    // Existing rows open the picker for an existing shape with edit actions enabled.
                    onOpenShapePicker(target, e.clientX, e.clientY, true);
                  }}
                  className={`intent-host flex items-center justify-between gap-2 px-2.5 py-2 rounded-[8px] text-[13px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)] ${
                    isSel ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]' : 'hover:bg-[var(--surface)]'
                  } ${isHidden ? 'opacity-45' : ''}`}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <button
                      type="button"
                      className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer shrink-0"
                      title={isHidden ? '显示' : '隐藏'}
                      aria-label={isHidden ? '显示该画笔区域' : '隐藏该画笔区域'}
                      aria-pressed={isHidden}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleHidden(key);
                      }}
                    >
                      <AppIcon name={isHidden ? 'eyeOff' : 'eye'} />
                    </button>
                    <button
                      type="button"
                      className={`shrink-0 cursor-pointer ${
                        isLocked ? 'text-[var(--warning)]' : 'text-[var(--text-2)] hover:text-[var(--text)]'
                      }`}
                      title={isLocked ? '解锁区域' : '锁定区域（禁止编辑/擦除/删除）'}
                      aria-label={isLocked ? '解锁该画笔区域' : '锁定该画笔区域'}
                      aria-pressed={isLocked}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleLocked(key);
                      }}
                    >
                      <AppIcon name={isLocked ? 'lock' : 'unlock'} />
                    </button>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: col.tagBg }} />
                        <span
                          className="truncate font-medium"
                          title={`#${order} ${clsLabelOf(b.cls)}`}
                        >
                          #{order} {clsLabelOf(b.cls)}
                        </span>
                      </div>
                      <div
                        className="mt-0.5 flex items-center gap-1 text-[11px] text-[var(--ink-muted)] min-w-0"
                        title={`画笔 · ${pixels !== null ? `${pixels} 像素` : `${b.mask.width}×${b.mask.height}`}`}
                      >
                        <AppIcon name="brush" className="!w-3 !h-3 shrink-0" />
                        <span className="truncate">
                          画笔 · {pixels !== null ? `${pixels} 像素` : `${b.mask.width}×${b.mask.height}`}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="intent-actions flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                      title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '修改标签'}
                      aria-label="修改画笔区域标签"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (actionsDisabled) return;
                        onOpenShapePicker(target, e.clientX, e.clientY, false);
                      }}
                    >
                      <AppIcon name="pen" />
                    </button>
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                      title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '复制'}
                      aria-label="复制画笔区域"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (actionsDisabled) return;
                        onDuplicate(target);
                      }}
                    >
                      <AppIcon name="copy" />
                    </button>
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      className="p-1 text-[var(--danger)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                      title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '删除'}
                      aria-label="删除画笔区域"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (actionsDisabled) return;
                        onDelete(target);
                      }}
                    >
                      <AppIcon name="trash" />
                    </button>
                  </div>
                </div>
              );
            })}
          </>
        ) : (
          draft.boxes.map((b, i) => {
            const target: ShapeTarget = { kind: 'box', idx: i };
            const key = `box:${i}`;
            const col = getClassColor(b.cls, classes);
            const isHidden = hiddenKeys.has(key);
            const isLocked = lockedKeys.has(key);
            const isSel = selectedTarget?.kind === 'box' && selectedTarget.idx === i;
            const actionsDisabled = lockedByOther || isLocked;
            return (
              <div
                key={key}
                role="option"
                aria-selected={isSel}
                aria-label={`目标框 ${i + 1}，${clsLabelOf(b.cls)}${isLocked ? '，已锁定' : ''}${isHidden ? '，已隐藏' : ''}`}
                tabIndex={0}
                data-active={isSel ? 'true' : undefined}
                onClick={() => onSelectRow(target)}
                onKeyDown={(e) => rowKeyDown(e, target, isLocked)}
                onDoubleClick={(e) => {
                  if (actionsDisabled || e.target !== e.currentTarget) return;
                  // Existing rows open the picker for an existing shape with edit actions enabled.
                  onOpenShapePicker(target, e.clientX, e.clientY, true);
                }}
                className={`intent-host flex items-center justify-between gap-2 px-2.5 py-2 rounded-[8px] text-[13px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)] ${
                  isSel ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]' : 'hover:bg-[var(--surface)]'
                } ${isHidden ? 'opacity-45' : ''}`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer shrink-0"
                    title={isHidden ? '显示' : '隐藏'}
                    aria-label={isHidden ? '显示该目标框' : '隐藏该目标框'}
                    aria-pressed={isHidden}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleHidden(key);
                    }}
                  >
                    <AppIcon name={isHidden ? 'eyeOff' : 'eye'} />
                  </button>
                  <button
                    type="button"
                    className={`shrink-0 cursor-pointer ${
                      isLocked ? 'text-[var(--warning)]' : 'text-[var(--text-2)] hover:text-[var(--text)]'
                    }`}
                    title={isLocked ? '解锁区域' : '锁定区域（禁止编辑/移动/删除）'}
                    aria-label={isLocked ? '解锁该目标框' : '锁定该目标框'}
                    aria-pressed={isLocked}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleLocked(key);
                    }}
                  >
                    <AppIcon name={isLocked ? 'lock' : 'unlock'} />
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
                    disabled={actionsDisabled}
                    className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '修改标签'}
                    aria-label="修改目标框标签"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (actionsDisabled) return;
                      onOpenShapePicker(target, e.clientX, e.clientY, false);
                    }}
                  >
                    <AppIcon name="pen" />
                  </button>
                  <button
                    type="button"
                    disabled={actionsDisabled}
                    className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '复制'}
                    aria-label="复制目标框"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (actionsDisabled) return;
                      onDuplicate(target);
                    }}
                  >
                    <AppIcon name="copy" />
                  </button>
                  <button
                    type="button"
                    disabled={actionsDisabled}
                    className="p-1 text-[var(--danger)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={actionsDisabled ? (isLocked ? '区域已锁定，请先解锁' : '只读模式，请先接管编辑权') : '删除'}
                    aria-label="删除目标框"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (actionsDisabled) return;
                      onDelete(target);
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
