// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatasetClassSpec, DatasetInfo, DatasetItem, MeResponse } from '../../../../../api/types';
import { WorkbenchHeader } from '../WorkbenchHeader';
import { WorkbenchToolbar } from '../WorkbenchToolbar';
import { ClassesModal } from '../ClassesModal';
import { HistorySlideOver } from '../HistorySlideOver';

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

const ME: MeResponse = {
  authenticated: true,
  public_origin: 'http://127.0.0.1:19426',
  login: 'alice',
  name: 'Alice',
  avatar_url: '',
  role: 'core',
  tier: 'core',
  tier_rank: 2,
  tier_code: 'core',
  tier_label: 'Core',
  is_admin: false,
  permissions: { force_unlock: true },
  token_scopes: [],
};

function makeItem(overrides: Partial<DatasetItem> = {}): DatasetItem {
  return {
    id: 1,
    dataset_id: 'ds1',
    token: 't1',
    image_token: 'img1',
    mask_token: '',
    name: 'a.png',
    split: 'train',
    width: 640,
    height: 480,
    status: 'pending',
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes: [],
    box_count: 0,
    polygons: [],
    polygon_count: 0,
    annotation_version: 1,
    annotation_source: 'human',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
    ...overrides,
  };
}

const CLASSES: DatasetClassSpec[] = [
  { id: 0, name: 'cat', label: 'cat', color: [255, 0, 0, 255] },
  { id: 1, name: 'dog', label: 'dog', color: [0, 255, 0, 255] },
];

const DATASET: DatasetInfo = {
  id: 'ds1',
  name: 'Read-only dataset',
  description: '',
  task_type: 'yolo',
  classes: CLASSES,
  total_items: 1,
  status_counts: {},
  zip_filename: '',
  zip_size_bytes: 0,
  zip_sha256: '',
};

function headerProps(overrides: Partial<Parameters<typeof WorkbenchHeader>[0]> = {}) {
  return {
    me: { ...ME, permissions: {} },
    datasetId: 'ds1',
    datasetName: 'Dataset',
    activeItem: makeItem(),
    pageOffset: 0,
    currentIdx: 0,
    totalMatched: 1,
    itemsLength: 1,
    statusMeta: { label: '待标注', bg: '#eee', text: '#333', dot: '#888' },
    isDirty: false,
    submitPending: false,
    reviewPending: false,
    lockedByOther: false,
    isSameUserOtherTab: false,
    lockOwnerDisplay: '',
    toastMsg: null,
    canUndo: true,
    canRedo: true,
    editBlocked: false,
    onNavigateBack: vi.fn(),
    onNavigateOrganize: vi.fn(),
    onTakeoverSameTab: vi.fn(),
    onClaimNext: vi.fn(),
    onForceTakeover: vi.fn(),
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onSubmitReview: vi.fn(),
    onApprove: vi.fn(),
    onMarkNeedsChanges: vi.fn(),
    onOpenHistory: vi.fn(),
    onOpenShortcuts: vi.fn(),
    ...overrides,
  };
}

describe('WorkbenchHeader read-only reasons and review actions', () => {
  it('shows complete read-only reasons and disables review actions when another user holds the lock', () => {
    const props = headerProps({
      activeItem: makeItem({ status: 'in_review' }),
      statusReadOnly: true,
      canReview: false,
      editBlocked: true,
      lockedByOther: true,
      lockOwnerDisplay: 'bob',
    });
    const { getByText, getByRole, queryByRole } = render(<WorkbenchHeader {...props} />);
    const badge = getByText(/只读：/);
    expect(badge.textContent).toContain('样本待审核，标注只读');
    expect(badge.textContent).toContain('正由 @bob 编辑');
    expect(queryByRole('button', { name: '提交审核' })).toBeNull();
    expect((getByRole('button', { name: '需修改' }) as HTMLButtonElement).disabled).toBe(true);
    expect((getByRole('button', { name: '通过' }) as HTMLButtonElement).disabled).toBe(true);
    expect(getByRole('button', { name: '领下一张空闲图' })).toBeTruthy();
  });

  it('enables review actions for in_review when review lease is safely available', () => {
    const onApprove = vi.fn();
    const onMarkNeedsChanges = vi.fn();
    const props = headerProps({
      activeItem: makeItem({ status: 'in_review' }),
      statusReadOnly: true,
      canReview: true,
      editBlocked: true,
      onApprove,
      onMarkNeedsChanges,
    });
    const { getByRole } = render(<WorkbenchHeader {...props} />);
    expect((getByRole('button', { name: '需修改' }) as HTMLButtonElement).disabled).toBe(false);
    expect((getByRole('button', { name: '通过' }) as HTMLButtonElement).disabled).toBe(false);
    expect((getByRole('button', { name: '撤销' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByRole('button', { name: '通过' }));
    fireEvent.click(getByRole('button', { name: '需修改' }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onMarkNeedsChanges).toHaveBeenCalledTimes(1);
  });

  it('disables review actions when canReview is omitted and the item is retained or revalidating', () => {
    for (const overrides of [
      { retainedReadOnly: true },
      { needsRevalidation: true },
      { releasedReadOnly: true },
    ]) {
      const props = headerProps({
        activeItem: makeItem({ status: 'in_review' }),
        statusReadOnly: true,
        editBlocked: true,
        ...overrides,
      });
      const { getByRole, unmount } = render(<WorkbenchHeader {...props} />);
      expect((getByRole('button', { name: '需修改' }) as HTMLButtonElement).disabled).toBe(true);
      expect((getByRole('button', { name: '通过' }) as HTMLButtonElement).disabled).toBe(true);
      unmount();
    }
  });

  it('treats approved as view-only with no claim/takeover or edit hints', () => {
    const props = headerProps({
      activeItem: makeItem({ status: 'approved' }),
      statusReadOnly: true,
      lockedByOther: false,
      isSameUserOtherTab: true,
      canReview: false,
      editBlocked: true,
    });
    const { getByText, queryByRole } = render(<WorkbenchHeader {...props} />);
    expect(getByText(/只读：/).textContent).toContain('样本已通过，仅可查看');
    expect(queryByRole('button', { name: '提交审核' })).toBeNull();
    expect(queryByRole('button', { name: '需修改' })).toBeNull();
    expect(queryByRole('button', { name: '通过' })).toBeNull();
    expect(queryByRole('button', { name: '在此标签页接管' })).toBeNull();
    expect(queryByRole('button', { name: '领下一张空闲图' })).toBeNull();
  });

  it('shows retained/released revalidation reasons', () => {
    const props = headerProps({
      activeItem: makeItem(),
      retainedReadOnly: true,
      releasedReadOnly: true,
      needsRevalidation: true,
      editBlocked: true,
    });
    const { getByText } = render(<WorkbenchHeader {...props} />);
    const text = getByText(/只读：/).textContent ?? '';
    expect(text).toContain('保留样本租约校验失败，正在重新校验');
    expect(text).toContain('租约校验失败，正在重新校验');
  });
});

describe('WorkbenchToolbar review action availability', () => {
  function renderToolbar(overrides: Partial<Parameters<typeof WorkbenchToolbar>[0]> = {}) {
    const props: Parameters<typeof WorkbenchToolbar>[0] = {
      isSeg: false,
      hasPrevPage: false,
      hasNextPage: false,
      currentIdx: 0,
      itemsLength: 1,
      editBlocked: false,
      verifyBlocked: false,
      tool: 'edit',
      isDirty: false,
      hasActiveItem: true,
      hasSelection: false,
      brushSize: 8,
      submitPending: false,
      reviewPending: false,
      showMaskOverlay: false,
      onPrev: vi.fn(),
      onNext: vi.fn(),
      onClaimNext: vi.fn(),
      onSelectDrawTool: vi.fn(),
      onSelectEditTool: vi.fn(),
      onSelectBrushTool: vi.fn(),
      onSelectEraserTool: vi.fn(),
      onBrushSizeChange: vi.fn(),
      onSave: vi.fn(),
      onVerify: vi.fn(),
      onDuplicate: vi.fn(),
      onDelete: vi.fn(),
      onZoomIn: vi.fn(),
      onZoomOut: vi.fn(),
      onActualSize: vi.fn(),
      onFit: vi.fn(),
      onToggleMask: vi.fn(),
      ...overrides,
    };
    return { props, ...render(<WorkbenchToolbar {...props} />) };
  }

  it('enables the approve button for reviewable in_review items while annotation editing stays blocked', () => {
    const { getByRole, props } = renderToolbar({
      editBlocked: true,
      verifyBlocked: false,
    });
    const approve = getByRole('button', { name: /^通过/ }) as HTMLButtonElement;
    const save = getByRole('button', { name: /^保存/ }) as HTMLButtonElement;
    const draw = getByRole('button', { name: /^画框/ }) as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    expect(save.disabled).toBe(true);
    expect(draw.disabled).toBe(true);
    fireEvent.click(approve);
    expect(props.onVerify).toHaveBeenCalledTimes(1);
  });

  it('disables approve for approved/read-only items and while review or submit is pending', () => {
    const blocked = renderToolbar({ editBlocked: true, verifyBlocked: true });
    expect((blocked.getByRole('button', { name: /^通过/ }) as HTMLButtonElement).disabled).toBe(true);
    blocked.unmount();

    const reviewPending = renderToolbar({
      editBlocked: true,
      verifyBlocked: false,
      reviewPending: true,
    });
    expect(
      (reviewPending.getByRole('button', { name: /^通过/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    reviewPending.unmount();

    const submitPending = renderToolbar({
      editBlocked: false,
      verifyBlocked: false,
      submitPending: true,
    });
    expect(
      (submitPending.getByRole('button', { name: /^通过/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe('read-only classes and history', () => {
  it('disables all classes management writes while staying viewable', () => {
    const createOrFindClass = vi.fn(async () => 0);
    const updateClasses = vi.fn(async () => ({}));
    const { getByText, getByPlaceholderText, getAllByRole, getByRole } = render(
      <ClassesModal
        open
        onClose={vi.fn()}
        dataset={DATASET}
        classError=""
        newClassInput="bird"
        onNewClassInputChange={vi.fn()}
        classEdits={{ 0: 'cat', 1: 'dog' }}
        setClassEdits={vi.fn()}
        updateClassesPending={false}
        createOrFindClass={createOrFindClass}
        updateClasses={updateClasses}
        readOnly
        notify={vi.fn()}
        defaultClass={0}
        onDefaultClassChange={vi.fn()}
      />,
    );
    expect(getByText(/当前为只读模式，可查看标签类别/)).toBeTruthy();
    const newInput = getByPlaceholderText('输入新标签名称，如：礁石、浮标') as HTMLInputElement;
    expect(newInput.disabled).toBe(true);
    const addButton = getByRole('button', { name: '添加标签' }) as HTMLButtonElement;
    expect(addButton.disabled).toBe(true);
    const allInputs = getAllByRole('textbox') as HTMLInputElement[];
    expect(allInputs.every((input) => input.disabled)).toBe(true);
    const saveButtons = getAllByRole('button', { name: '保存名称' }) as HTMLButtonElement[];
    expect(saveButtons.every((button) => button.disabled)).toBe(true);
    const deleteButtons = getAllByRole('button', { name: /删除标签/ }) as HTMLButtonElement[];
    expect(deleteButtons.every((button) => button.disabled)).toBe(true);
    fireEvent.submit(newInput.closest('form')!);
    fireEvent.click(addButton);
    saveButtons.forEach((button) => fireEvent.click(button));
    deleteButtons.forEach((button) => fireEvent.click(button));
    expect(createOrFindClass).not.toHaveBeenCalled();
    expect(updateClasses).not.toHaveBeenCalled();
  });

  it('keeps history visible but disables rollback in read-only mode', () => {
    const onRollback = vi.fn();
    const { getByText, getByRole } = render(
      <HistorySlideOver
        open
        onClose={vi.fn()}
        history={[
          { id: 1, version: 2, source: 'human', author: 'alice', created_at: 1700000000 },
          { id: 2, version: 1, source: 'human', author: 'alice', created_at: 1699990000 },
        ]}
        lockedByOther
        onRollback={onRollback}
      />,
    );
    expect(getByText(/当前为只读模式，可查看历史版本，但不可回滚/)).toBeTruthy();
    expect(getByText(/v2/)).toBeTruthy();
    const rollbackButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].filter((button) => button.textContent?.includes('恢复此版本'));
    expect(rollbackButtons.length).toBe(2);
    expect(rollbackButtons.every((button) => button.disabled)).toBe(true);
    rollbackButtons.forEach((button) => fireEvent.click(button));
    expect(onRollback).not.toHaveBeenCalled();
  });
});
