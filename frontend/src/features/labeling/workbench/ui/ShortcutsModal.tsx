import { Modal } from '../../../../components/Modal';

export function ShortcutsModal({
  open,
  onClose,
  isSeg,
}: {
  open: boolean;
  onClose: () => void;
  isSeg: boolean;
}) {
  const rows: Array<[string, string]> = [
    ['W', isSeg ? '画区域模式' : '画框模式'],
    ['E', '编辑模式（移动 / 缩放 / 顶点）'],
    ...(isSeg
      ? ([
          ['B', '画笔模式'],
          ['Shift + E / X', '橡皮模式（只擦所选画笔）'],
          ['[ / ]', '减小 / 增大画笔尺寸（1–100 像素）'],
          ['M', '切换 Seg 掩码'],
          ['点击多边形边', '编辑模式下插入顶点'],
          ['Alt + 点击顶点', '删除顶点（至少保留 3 个）'],
          ['Alt + H', '显隐所选区域'],
          ['Alt + L', '锁定 / 解锁所选区域'],
        ] as Array<[string, string]>)
      : []),
    ['A / ←', '上一张'],
    ['D / →', '下一张'],
    ['N', '领取下一张空闲图'],
    ['Space', '通过审核并进入下一张'],
    ['Ctrl + S', '保存草稿'],
    ['Ctrl + D', '复制所选标注'],
    ['Delete / Backspace', '删除所选标注'],
    ['列表 Enter / 空格 / Delete', '选择 / 删除当前区域'],
    ['Ctrl + Z / Ctrl + Y', '撤销 / 重做'],
    ['1 - 9', '切换 / 修改标注类别'],
    ['+ / - / 滚轮', '缩放画布'],
    ['Shift + 1', '1:1 实际像素'],
    ['F / 0', '适应屏幕'],
    ['Shift/Alt + 拖拽 / 中键', '平移画布'],
    ['Esc', '取消绘制 / 返回编辑'],
  ];
  return (
    <Modal open={open} onClose={onClose} title="标注快捷键" maxWidth={820}>
      <div className="grid grid-cols-2 gap-x-10 gap-y-1.5 text-[13.5px]">
        {rows.map(([k, desc]) => (
          <div
            key={k}
            className="flex items-center justify-between gap-3 py-1.5 border-b border-[var(--line)]"
          >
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
