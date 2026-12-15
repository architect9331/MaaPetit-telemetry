import { Modal } from '../../../components/Modal';

export function ShortcutsModal({
  open,
  onClose,
  isSeg,
}: {
  open: boolean;
  onClose: () => void;
  isSeg: boolean;
}) {
  return (
    <Modal open={open} onClose={onClose} title="标注快捷键 (LabelImg)">
      <div className="grid grid-cols-2 gap-x-8 gap-y-3 text-[14px]">
        {[
          ['W', isSeg ? '切换至画区域模式' : '切换至画框模式'],
          ['E', '切换至编辑模式（移动 / 缩放）'],
          ['A / ←', '上一张图片'],
          ['D / →', '下一张图片'],
          ['N', '领取下一张空闲图片'],
          ['Space', '通过审核并进入下一张'],
          ['Ctrl + S', '保存当前草稿'],
          ['Ctrl + D', '复制选中标注'],
          ['Delete / Backspace', '删除选中标注'],
          ['Ctrl + Z / Ctrl + Y', '撤销 / 重做'],
          ['1 - 9', '切换类别 / 修改选中标注类别'],
          ['+ / - / 滚轮', '放大 / 缩小画布'],
          ['F / 0', '恢复适应屏幕比例'],
          ['Alt + 拖拽 / 中键', '平移画布'],
          ['Esc', '取消当前绘制 / 返回编辑模式'],
        ].map(([k, desc]) => (
          <div key={k} className="flex items-center justify-between gap-3 py-1.5 border-b border-[var(--line)]">
            <span className="text-[var(--ink-muted)]">{desc}</span>
            <kbd className="mono text-[12px] px-2 py-0.5 rounded-[6px] bg-[var(--surface)] text-[var(--text)] shrink-0">
              {k}
            </kbd>
          </div>
        ))}
      </div>
    </Modal>
  );
}
