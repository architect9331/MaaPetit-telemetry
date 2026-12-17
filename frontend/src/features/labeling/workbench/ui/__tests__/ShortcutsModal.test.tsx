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
    const { getByText, queryByText } = render(
      <ShortcutsModal open onClose={vi.fn()} isSeg={true} />,
    );
    expect(getByText('切换至画区域模式')).toBeTruthy();
    expect(getByText('B')).toBeTruthy();
    expect(getByText('Shift + E / X')).toBeTruthy();
    expect(getByText('切换 Seg 掩码')).toBeTruthy();
    expect(getByText('M')).toBeTruthy();
    expect(getByText('Alt + H')).toBeTruthy();
    expect(getByText('Alt + L')).toBeTruthy();
    expect(getByText('Shift + 1')).toBeTruthy();
    expect(getByText('F / 0')).toBeTruthy();
    expect(getByText('+ / - / 滚轮')).toBeTruthy();
    expect(queryByText('W')).toBeTruthy();
  });

  it('omits Seg-only rows in YOLO mode', () => {
    const { getByText, queryByText } = render(
      <ShortcutsModal open onClose={vi.fn()} isSeg={false} />,
    );
    expect(getByText('切换至画框模式')).toBeTruthy();
    expect(queryByText('M')).toBeNull();
    expect(queryByText('Shift + E / X')).toBeNull();
    expect(queryByText('Alt + H')).toBeNull();
    expect(queryByText('B')).toBeNull();
  });
});
