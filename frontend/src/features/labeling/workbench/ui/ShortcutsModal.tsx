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
    ['W', isSeg ? '切换至画区域模式' : '切换至画框模式'],
    ['E', '切换至编辑模式（移动 / 缩放 / 顶点）'],
    ...(isSeg
      ? ([
          ['B', '切换至画笔模式'],
          ['Shift + E / X', '切换至橡皮模式（仅擦除所选画笔区域）'],
          ['[ / ]', '减小 / 增大画笔尺寸（1–100 自然像素）'],
          ['M', '切换 Seg 掩码'],
          ['编辑模式点击选中多边形边', '在边上插入顶点'],
          ['Alt + 点击顶点', '删除顶点（至少保留 3 个）'],
          ['Alt + H', '显示 / 隐藏所选区域'],
          ['Alt + L', '锁定 / 解锁所选区域'],
        ] as Array<[string, string]>)
      : []),
    ['A / ←', '上一张图片'],
    ['D / →', '下一张图片'],
    ['N', '领取下一张空闲图片'],
    ['Space', '通过审核并进入下一张'],
    ['Ctrl + S', '保存当前草稿'],
    ['Ctrl + D', '复制选中标注'],
    ['Delete / Backspace', '删除选中标注'],
    ['列表 Enter / 空格 / Delete', '键盘选择 / 删除当前区域'],
    ['Ctrl + Z / Ctrl + Y', '撤销 / 重做'],
    ['1 - 9', '切换类别 / 修改选中标注类别'],
    ['+ / - / 滚轮', '放大 / 缩小画布'],
    ['Shift + 1', '1:1 实际像素显示'],
    ['F / 0', '恢复适应屏幕比例'],
    ['Shift + 拖拽 / Alt + 拖拽 / 中键', '平移画布'],
    ['Esc', '取消当前绘制 / 返回编辑模式'],
  ];
  return (
    <Modal open={open} onClose={onClose} title="标注快捷键">
      <div className="grid grid-cols-2 gap-x-8 gap-y-3 text-[14px]">
        {rows.map(([k, desc]) => (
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
