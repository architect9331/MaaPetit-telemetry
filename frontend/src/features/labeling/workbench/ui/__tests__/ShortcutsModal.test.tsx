// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ShortcutsModal } from '../ShortcutsModal';

let showModalSpy: ReturnType<typeof vi.spyOn> | null = null;
let closeSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype;
  if (typeof proto.showModal !== 'function') {
    Object.defineProperty(proto, 'showModal', {
      configurable: true,
      value: function showModal(this: HTMLDialogElement) {
        this.setAttribute('open', '');
      },
    });
  }
  if (typeof proto.close !== 'function') {
    Object.defineProperty(proto, 'close', {
      configurable: true,
      value: function close(this: HTMLDialogElement) {
        this.removeAttribute('open');
      },
    });
  }
  showModalSpy = vi.spyOn(proto, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  });
  closeSpy = vi.spyOn(proto, 'close').mockImplementation(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

afterAll(() => {
  showModalSpy?.mockRestore();
  closeSpy?.mockRestore();
});

describe('ShortcutsModal', () => {
  it('lists Seg shortcuts including the M mask toggle', () => {
    const { container, getByText, queryByText } = render(
      <ShortcutsModal open onClose={vi.fn()} isSeg={true} />,
    );
    expect(getByText('画区域模式')).toBeTruthy();
    expect(getByText('画笔模式')).toBeTruthy();
    expect(getByText('橡皮模式（只擦所选画笔）')).toBeTruthy();
    expect(getByText('M')).toBeTruthy();
    expect(getByText('切换 Seg 掩码')).toBeTruthy();
    expect(getByText('点击多边形边')).toBeTruthy();
    expect(getByText('编辑模式下插入顶点')).toBeTruthy();
    expect(getByText('Alt + H')).toBeTruthy();
    expect(getByText('显隐所选区域')).toBeTruthy();
    expect(getByText('Alt + L')).toBeTruthy();
    expect(getByText('锁定 / 解锁所选区域')).toBeTruthy();
    expect(getByText('Shift + 1')).toBeTruthy();
    expect(getByText('F / 0')).toBeTruthy();
    expect(getByText('+ / - / 滚轮')).toBeTruthy();
    expect(getByText('保存草稿')).toBeTruthy();
    expect(getByText('适应屏幕')).toBeTruthy();
    expect(queryByText('W')).toBeTruthy();
    // Slightly wider dialog so the concise two-column list fits without scrolling.
    const dialog = container.querySelector('dialog');
    expect(dialog?.getAttribute('style')).toContain('820px');
  });

  it('omits Seg-only rows in YOLO mode', () => {
    const { getByText, queryByText } = render(
      <ShortcutsModal open onClose={vi.fn()} isSeg={false} />,
    );
    expect(getByText('画框模式')).toBeTruthy();
    expect(queryByText('M')).toBeNull();
    expect(queryByText('Shift + E / X')).toBeNull();
    expect(queryByText('Alt + H')).toBeNull();
    expect(queryByText('B')).toBeNull();
  });
});
