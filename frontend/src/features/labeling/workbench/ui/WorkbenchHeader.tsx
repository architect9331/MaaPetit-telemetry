import { AppIcon } from '../../../../components/Icon';
import type { DatasetItem, MeResponse } from '../../../../api/types';
import type { StatusMeta } from '../../labelHelpers';

export function WorkbenchHeader({
  me,
  datasetId,
  datasetName,
  activeItem,
  pageOffset,
  currentIdx,
  totalMatched,
  itemsLength,
  statusMeta,
  isDirty,
  submitPending,
  reviewPending,
  lockedByOther,
  isSameUserOtherTab,
  lockOwnerDisplay,
  toastMsg,
  canUndo,
  canRedo,
  editBlocked,
  onNavigateBack,
  onNavigateOrganize,
  onTakeoverSameTab,
  onClaimNext,
  onForceTakeover,
  onUndo,
  onRedo,
  onSubmitReview,
  onMarkNeedsChanges,
  onOpenHistory,
  onOpenShortcuts,
}: {
  me: MeResponse;
  datasetId: string;
  datasetName: string;
  activeItem: DatasetItem | undefined;
  pageOffset: number;
  currentIdx: number;
  totalMatched: number;
  itemsLength: number;
  statusMeta: StatusMeta;
  isDirty: boolean;
  submitPending: boolean;
  reviewPending: boolean;
  lockedByOther: boolean;
  isSameUserOtherTab: boolean;
  lockOwnerDisplay: string;
  toastMsg: string | null;
  canUndo: boolean;
  canRedo: boolean;
  editBlocked: boolean;
  onNavigateBack: () => void;
  onNavigateOrganize: () => void;
  onTakeoverSameTab: () => void;
  onClaimNext: () => void;
  onForceTakeover: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSubmitReview: () => void;
  onMarkNeedsChanges: () => void;
  onOpenHistory: () => void;
  onOpenShortcuts: () => void;
}) {
  return (
    <header className="h-12 shrink-0 flex items-center justify-between gap-3 px-4 border-b border-[var(--border)] bg-[var(--bg-deep)]">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          className="mp-btn h-8 px-2.5 shrink-0"
          onClick={onNavigateBack}
          aria-label="返回数据集列表"
        >
          <AppIcon name="arrowLeft" />
          <span className="hidden sm:inline">返回</span>
        </button>

        <button
          type="button"
          className="mp-btn h-8 px-2.5 shrink-0"
          onClick={onNavigateOrganize}
          title="整理样本 Split / 批量审核与导出"
        >
          <AppIcon name="sliders" />
          <span className="hidden sm:inline">整理与导出</span>
        </button>

        <span className="text-[14px] font-medium text-[var(--text)] truncate">{datasetName}</span>

        {activeItem && (
          <>
            <span className="mp-meta truncate">
              {currentIdx >= 0 ? `${pageOffset + currentIdx + 1}/${totalMatched || itemsLength}` : '当前'} · {activeItem.name}
            </span>
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-[8px] text-[12px] font-medium shrink-0"
              style={{ background: statusMeta.bg, color: statusMeta.text }}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: statusMeta.dot }} />
              {statusMeta.label}
            </span>
            <span className="text-[12px] shrink-0" style={{ color: isDirty ? 'var(--warn)' : 'var(--text-3)' }}>
              {submitPending ? '保存中...' : isDirty ? '● 未保存' : '已保存'}
            </span>
          </>
        )}

        {toastMsg && <span className="mp-tag mp-tag-accent shrink-0">{toastMsg}</span>}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {lockedByOther && activeItem && (
          <div className="flex items-center gap-2 px-2.5 py-1 rounded-[8px] bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] font-medium">
            <span>
              {isSameUserOtherTab
                ? '你已在另一标签页编辑此图（只读）'
                : `正由 @${lockOwnerDisplay} 标注中（只读）`}
            </span>
            {isSameUserOtherTab ? (
              <button type="button" className="underline cursor-pointer" onClick={onTakeoverSameTab}>
                在此标签页接管
              </button>
            ) : (
              <>
                <button type="button" className="underline cursor-pointer" onClick={onClaimNext}>
                  领下一张空闲图
                </button>
                {me.permissions.force_unlock && (
                  <button
                    type="button"
                    className="underline cursor-pointer text-[var(--danger-text)]"
                    onClick={onForceTakeover}
                  >
                    强制接管
                  </button>
                )}
              </>
            )}
          </div>
        )}

        <button
          type="button"
          className="mp-btn h-8 px-2"
          onClick={onUndo}
          disabled={!canUndo || editBlocked}
          title="撤销 (Ctrl+Z)"
          aria-label="撤销"
        >
          <AppIcon name="undo" />
        </button>
        <button
          type="button"
          className="mp-btn h-8 px-2"
          onClick={onRedo}
          disabled={!canRedo || editBlocked}
          title="重做 (Ctrl+Shift+Z)"
          aria-label="重做"
        >
          <AppIcon name="redo" />
        </button>

        {activeItem && activeItem.status !== 'in_review' && (
          <button
            type="button"
            className="mp-btn h-8 px-3"
            disabled={editBlocked || submitPending}
            onClick={onSubmitReview}
          >
            提交审核
          </button>
        )}

        {activeItem && activeItem.status === 'in_review' && (
          <button
            type="button"
            className="mp-btn mp-btn-danger h-8 px-3"
            disabled={editBlocked || reviewPending}
            onClick={onMarkNeedsChanges}
          >
            需修改
          </button>
        )}

        {activeItem && (
          <button type="button" className="mp-btn h-8 px-3" onClick={onOpenHistory}>
            版本历史
          </button>
        )}

        <button type="button" className="mp-btn h-8 px-3" onClick={onOpenShortcuts} title="查看快捷键">
          <AppIcon name="code" />
          <span className="hidden lg:inline">快捷键</span>
        </button>
      </div>
    </header>
  );
}
