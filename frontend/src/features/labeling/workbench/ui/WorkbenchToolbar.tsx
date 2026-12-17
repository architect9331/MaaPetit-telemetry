import { RailButton } from './RailButton';
import type { ToolMode } from '../types';

export function WorkbenchToolbar({
  isSeg,
  hasPrevPage,
  hasNextPage,
  currentIdx,
  itemsLength,
  editBlocked,
  verifyBlocked,
  tool,
  isDirty,
  hasActiveItem,
  hasSelection,
  brushSize,
  submitPending,
  reviewPending,
  showMaskOverlay,
  onPrev,
  onNext,
  onClaimNext,
  onSelectDrawTool,
  onSelectEditTool,
  onSelectBrushTool,
  onSelectEraserTool,
  onBrushSizeChange,
  onSave,
  onVerify,
  onDuplicate,
  onDelete,
  onZoomIn,
  onZoomOut,
  onActualSize,
  onFit,
  onToggleMask,
}: {
  isSeg: boolean;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  currentIdx: number;
  itemsLength: number;
  editBlocked: boolean;
  /** Blocks review/verify only (in_review is annotation-read-only yet still reviewable). */
  verifyBlocked: boolean;
  tool: ToolMode;
  isDirty: boolean;
  hasActiveItem: boolean;
  hasSelection: boolean;
  brushSize: number;
  submitPending: boolean;
  reviewPending: boolean;
  showMaskOverlay: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClaimNext: () => void;
  onSelectDrawTool: () => void;
  onSelectEditTool: () => void;
  onSelectBrushTool: () => void;
  onSelectEraserTool: () => void;
  onBrushSizeChange: (size: number) => void;
  onSave: () => void;
  onVerify: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onActualSize: () => void;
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
      {isSeg && (
        <>
          <RailButton
            icon="brush"
            label="画笔"
            shortcut="B"
            disabled={editBlocked}
            active={!editBlocked && tool === 'brush'}
            onClick={onSelectBrushTool}
          />
          <RailButton
            icon="eraser"
            label="橡皮"
            shortcut="Shift+E"
            disabled={editBlocked}
            active={!editBlocked && tool === 'eraser'}
            onClick={onSelectEraserTool}
          />
          <div
            className="w-[60px] flex flex-col items-center gap-0.5 rounded-[8px] bg-[var(--surface)] py-1 text-[10px] text-[var(--text-2)]"
            aria-label="画笔大小"
            title="画笔大小（自然像素，[ / ] 调整）"
          >
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="w-4 h-4 leading-none rounded hover:bg-[var(--surface-2)] cursor-pointer"
                aria-label="减小画笔"
                onClick={() => onBrushSizeChange(Math.max(1, brushSize - 2))}
              >
                −
              </button>
              <span className="mono w-6 text-center text-[11px] text-[var(--text)]">{brushSize}</span>
              <button
                type="button"
                className="w-4 h-4 leading-none rounded hover:bg-[var(--surface-2)] cursor-pointer"
                aria-label="增大画笔"
                onClick={() => onBrushSizeChange(Math.min(100, brushSize + 2))}
              >
                +
              </button>
            </div>
            <span>画笔 px</span>
          </div>
        </>
      )}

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
        disabled={!hasActiveItem || verifyBlocked || submitPending || reviewPending}
        onClick={onVerify}
      />

      <div className="w-10 h-px bg-[var(--line)] my-1" />

      <RailButton
        icon="copy"
        label="复制"
        shortcut="Ctrl+D"
        disabled={!hasSelection || editBlocked}
        onClick={onDuplicate}
      />
      <RailButton
        icon="trash"
        label="删除"
        shortcut="Del"
        disabled={!hasSelection || editBlocked}
        onClick={onDelete}
      />

      <div className="w-10 h-px bg-[var(--line)] my-1" />

      <RailButton icon="zoomIn" label="放大" shortcut="+" onClick={onZoomIn} />
      <RailButton icon="zoomOut" label="缩小" shortcut="-" onClick={onZoomOut} />
      <RailButton icon="search" label="1:1" shortcut="Shift+1" onClick={onActualSize} />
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
