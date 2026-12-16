import { RailButton } from './RailButton';
import type { ToolMode } from './types';

export function WorkbenchToolbar({
  isSeg,
  hasPrevPage,
  hasNextPage,
  currentIdx,
  itemsLength,
  editBlocked,
  tool,
  isDirty,
  hasActiveItem,
  selectedIdx,
  submitPending,
  reviewPending,
  showMaskOverlay,
  onPrev,
  onNext,
  onClaimNext,
  onSelectDrawTool,
  onSelectEditTool,
  onSave,
  onVerify,
  onDuplicate,
  onDelete,
  onZoomIn,
  onZoomOut,
  onFit,
  onToggleMask,
}: {
  isSeg: boolean;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  currentIdx: number;
  itemsLength: number;
  editBlocked: boolean;
  tool: ToolMode;
  isDirty: boolean;
  hasActiveItem: boolean;
  selectedIdx: number | null;
  submitPending: boolean;
  reviewPending: boolean;
  showMaskOverlay: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClaimNext: () => void;
  onSelectDrawTool: () => void;
  onSelectEditTool: () => void;
  onSave: () => void;
  onVerify: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  onToggleMask: () => void;
}) {
  return (
    <aside
      className="w-[76px] shrink-0 border-r border-[var(--border)] bg-[var(--bg-deep)] py-2.5 flex flex-col items-center gap-1 overflow-y-auto no-scrollbar"
      aria-label="标注工具栏"
    >
      <RailButton
        icon="chevronLeft"
        label="上一张"
        shortcut="A"
        disabled={currentIdx <= 0 && !hasPrevPage}
        onClick={onPrev}
      />
      <RailButton
        icon="chevronRight"
        label="下一张"
        shortcut="D"
        disabled={
          currentIdx < 0
            ? itemsLength === 0 && !hasNextPage
            : currentIdx >= itemsLength - 1 && !hasNextPage
        }
        onClick={onNext}
      />
      <RailButton icon="lock" label="领空闲图" shortcut="N" onClick={onClaimNext} />

      <div className="w-10 h-px bg-[var(--line)] my-1" />

      <RailButton
        icon={isSeg ? 'shapes' : 'box'}
        label={isSeg ? '画区域' : '画框'}
        shortcut="W"
        disabled={editBlocked}
        active={!editBlocked && tool === 'draw'}
        onClick={onSelectDrawTool}
      />
      <RailButton
        icon="pen"
        label="编辑"
        shortcut="E"
        disabled={editBlocked}
        active={!editBlocked && tool === 'edit'}
        onClick={onSelectEditTool}
      />

      <div className="w-10 h-px bg-[var(--line)] my-1" />

      <RailButton
        icon="file"
        label="保存"
        shortcut="Ctrl+S"
        badgeDot={isDirty}
        disabled={!hasActiveItem || editBlocked || submitPending}
        onClick={onSave}
      />
      <RailButton
        icon="check"
        label="通过"
        shortcut="Space"
        accent
        disabled={!hasActiveItem || editBlocked || submitPending || reviewPending}
        onClick={onVerify}
      />

      <div className="w-10 h-px bg-[var(--line)] my-1" />

      <RailButton
        icon="copy"
        label="复制"
        shortcut="Ctrl+D"
        disabled={selectedIdx === null || editBlocked}
        onClick={onDuplicate}
      />
      <RailButton
        icon="trash"
        label="删除"
        shortcut="Del"
        disabled={selectedIdx === null || editBlocked}
        onClick={onDelete}
      />

      <div className="w-10 h-px bg-[var(--line)] my-1" />

      <RailButton icon="zoomIn" label="放大" shortcut="+" onClick={onZoomIn} />
      <RailButton icon="zoomOut" label="缩小" shortcut="-" onClick={onZoomOut} />
      <RailButton icon="sliders" label="适屏" shortcut="F" onClick={onFit} />

      {isSeg && (
        <>
          <div className="w-10 h-px bg-[var(--line)] my-1" />
          <RailButton
            icon={showMaskOverlay ? 'eye' : 'eyeOff'}
            label="掩码"
            shortcut="M"
            active={showMaskOverlay}
            onClick={onToggleMask}
          />
        </>
      )}
    </aside>
  );
}
