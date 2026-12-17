// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryClient } from '@tanstack/react-query';
import type { DatasetItem } from '../../../../../api/types';
import type { WorkbenchState } from '../../session';
import type { WorkbenchLease } from '../../session';
import type { AnnotationMutations, DraftAccess } from '../../draft';
import { PAGE_SIZE } from '../../dataset';
import { useWorkbenchNavigation } from '../useWorkbenchNavigation';

const apiMocks = vi.hoisted(() => ({
  claimNextItem: vi.fn(),
  claimItem: vi.fn(),
  releaseItem: vi.fn(),
  datasetItems: vi.fn(),
}));

vi.mock('../../../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      claimNextItem: apiMocks.claimNextItem,
      claimItem: apiMocks.claimItem,
      releaseItem: apiMocks.releaseItem,
      datasetItems: apiMocks.datasetItems,
    },
  };
});

function makeItem(id: number, status: DatasetItem['status'] = 'pending'): DatasetItem {
  return {
    id,
    dataset_id: 'ds1',
    token: `token-${id}`,
    image_token: `image-${id}`,
    mask_token: `mask-${id}`,
    name: `image-${id}.jpg`,
    split: 'train',
    width: 640,
    height: 480,
    status,
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes: [],
    box_count: 0,
    polygons: [],
    polygon_count: 0,
    brush_masks: [],
    brush_count: 0,
    annotation_version: 1,
    annotation_source: '',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
  };
}

function setupNavigation({
  activeItem,
  items,
  currentIdx,
  totalMatched,
  pageOffset = 0,
  statusFilter = '',
  isDirty = false,
  autoSave = true,
  lockedByOther = false,
  draftLockedByOther,
}: {
  activeItem: DatasetItem;
  items: DatasetItem[];
  currentIdx?: number;
  totalMatched?: number;
  pageOffset?: number;
  statusFilter?: string;
  isDirty?: boolean;
  autoSave?: boolean;
  lockedByOther?: boolean;
  draftLockedByOther?: boolean;
}) {
  const setSelectedId = vi.fn();
  const setPendingLocateId = vi.fn();
  const setPageOffset = vi.fn();
  const setStatusFilter = vi.fn();
  const setPendingSwitchId = vi.fn();
  const notify = vi.fn();
  const clearRetainedSnapshot = vi.fn();
  const adoptLease = vi.fn();
  const releaseLeaseForSwitch = vi.fn();
  const clearLease = vi.fn();
  const isLeaseHeldFor = vi.fn<(id: number) => boolean>(() => false);
  const isMounted = vi.fn(() => true);
  const invalidateQueries = vi.fn();

  const state = {
    statusFilter,
    setStatusFilter,
    pageOffset,
    setPageOffset,
    selectedId: activeItem.id,
    setSelectedId,
    pendingSwitchId: null,
    setPendingSwitchId,
    pendingLocateId: null,
    setPendingLocateId,
    setIsDirty: vi.fn(),
  } as unknown as WorkbenchState;

  const session = {
    adoptLease,
    releaseLeaseForSwitch,
    clearRetainedSnapshot,
    clearLease,
    isLeaseHeldFor,
    isMounted,
  } as unknown as WorkbenchLease;

  const draftAccess = { getEditSeq: () => 7 } as unknown as DraftAccess;
  const submitMut = {
    mutateAsync: vi.fn(() => Promise.resolve({ item: { ...activeItem, status: 'approved' }, version: 2 })),
    isPending: false,
  } as unknown as AnnotationMutations['submitMut'];
  const reviewMut = {
    mutateAsync: vi.fn(() => Promise.resolve({ item: { ...activeItem, status: 'approved' }, version: 2 })),
    isPending: false,
  } as unknown as AnnotationMutations['reviewMut'];
  const handleSubmitError = vi.fn(() => false);
  const saveDraftNow = vi.fn(() => Promise.resolve(true));

  const { result } = renderHook(() =>
    useWorkbenchNavigation({
      state,
      session,
      draftAccess,
      activeItem,
      items,
      currentIdx: currentIdx ?? items.findIndex((i) => i.id === activeItem.id),
      totalMatched: totalMatched ?? items.length,
      hasItemsPage: true,
      datasetId: 'ds1',
      clientSessionId: 'sid',
      isDirty,
      autoSave,
      lockedByOther,
      draftLockedByOther,
      canvasReady: true,
      submitMut,
      reviewMut,
      handleSubmitError,
      saveDraftNow,
      notify,
      qc: { invalidateQueries } as unknown as QueryClient,
    }),
  );

  return {
    result,
    setSelectedId,
    setPendingLocateId,
    setPageOffset,
    setStatusFilter,
    setPendingSwitchId,
    notify,
    clearRetainedSnapshot,
    adoptLease,
    releaseLeaseForSwitch,
    clearLease,
    invalidateQueries,
    submitMut,
    reviewMut,
    isLeaseHeldFor,
    saveDraftNow,
  };
}

function applyUpdater(mock: ReturnType<typeof vi.fn>, prev: number | null) {
  const calls = mock.mock.calls.filter(([arg]) => typeof arg === 'function');
  expect(calls.length).toBeGreaterThan(0);
  return (calls[calls.length - 1][0] as (p: number | null) => number | null)(prev);
}

beforeEach(() => {
  apiMocks.claimNextItem.mockReset();
  apiMocks.claimItem.mockReset();
  apiMocks.releaseItem.mockReset();
  apiMocks.datasetItems.mockReset();
  apiMocks.releaseItem.mockResolvedValue({ ok: true });
});

describe('verifyAndNext empty-queue fallback', () => {
  it('prefers a non-empty claim-next result over the visible next row', async () => {
    const items = [makeItem(1), makeItem(2), makeItem(3)];
    const claimed = makeItem(9);
    apiMocks.claimNextItem.mockResolvedValue({ ok: true, empty: false, item: claimed });
    const h = setupNavigation({ activeItem: items[0], items, currentIdx: 0 });

    await act(async () => {
      await h.result.current.verifyAndNext();
    });

    expect(h.submitMut.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: 1,
        asDraft: false,
        autoApprove: true,
        keepLock: false,
        preserveRetained: true,
        seq: 7,
      }),
    );
    expect(apiMocks.claimNextItem).toHaveBeenCalledWith({
      datasetId: 'ds1',
      clientSessionId: 'sid',
      excludeItemId: 1,
      status: undefined,
      afterId: undefined,
    });
    expect(h.releaseLeaseForSwitch).toHaveBeenCalledWith(9, 1);
    expect(h.adoptLease).toHaveBeenCalledWith(9, claimed);
    expect(h.setPendingLocateId).toHaveBeenCalledWith(9);
    expect(h.setSelectedId).toHaveBeenCalledWith(9);
    expect(h.setSelectedId).not.toHaveBeenCalledWith(2);
    expect(apiMocks.datasetItems).not.toHaveBeenCalled();
    expect(apiMocks.releaseItem).not.toHaveBeenCalled();
  });

  it('selects the next visible row when claim-next is empty', async () => {
    const items = [makeItem(1), makeItem(2), makeItem(3)];
    apiMocks.claimNextItem.mockResolvedValue({ ok: true, empty: true, item: null });
    const h = setupNavigation({ activeItem: items[0], items, currentIdx: 0 });

    await act(async () => {
      await h.result.current.verifyAndNext();
    });

    expect(h.clearRetainedSnapshot).toHaveBeenCalledWith(1);
    expect(h.releaseLeaseForSwitch).toHaveBeenCalledWith(2, 1);
    expect(h.setSelectedId).toHaveBeenCalledWith(2);
    expect(h.setSelectedId).not.toHaveBeenCalledWith(null);
    expect(applyUpdater(h.setPendingLocateId, 1)).toBeNull();
    expect(h.adoptLease).not.toHaveBeenCalled();
    expect(apiMocks.datasetItems).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalledWith('暂无空闲待标图片');
  });

  it('moves to the first item of the next page when at the last row', async () => {
    const items = [makeItem(1), makeItem(2)];
    const nextPageItem = makeItem(PAGE_SIZE + 1);
    apiMocks.claimNextItem.mockResolvedValue({ ok: true, empty: true, item: null });
    apiMocks.datasetItems.mockResolvedValue({
      ok: true,
      dataset: {},
      total_all: PAGE_SIZE + 2,
      total_matched: PAGE_SIZE + 2,
      items: [nextPageItem],
    });
    apiMocks.claimItem.mockResolvedValue({ ok: true, item: nextPageItem });
    const h = setupNavigation({
      activeItem: items[1],
      items,
      currentIdx: 1,
      totalMatched: PAGE_SIZE + 2,
      pageOffset: 0,
    });

    await act(async () => {
      await h.result.current.verifyAndNext();
    });

    expect(apiMocks.datasetItems).toHaveBeenCalledWith({
      datasetId: 'ds1',
      status: '',
      offset: PAGE_SIZE,
      limit: PAGE_SIZE,
      availableOnly: true,
      clientSessionId: 'sid',
    });
    expect(apiMocks.claimItem).toHaveBeenCalledWith({
      itemId: nextPageItem.id,
      clientSessionId: 'sid',
    });
    expect(h.setPageOffset).toHaveBeenCalledWith(PAGE_SIZE);
    expect(h.setPendingLocateId).toHaveBeenCalledWith(nextPageItem.id);
    expect(h.setSelectedId).toHaveBeenCalledWith(nextPageItem.id);
    expect(h.adoptLease).toHaveBeenCalledWith(nextPageItem.id, nextPageItem);
    expect(h.notify).not.toHaveBeenCalledWith('暂无空闲待标图片');
  });

  it('clears selection at the end of the list when there is no next page', async () => {
    const items = [makeItem(1), makeItem(2)];
    apiMocks.claimNextItem.mockResolvedValue({ ok: true, empty: true, item: null });
    const h = setupNavigation({
      activeItem: items[1],
      items,
      currentIdx: 1,
      totalMatched: 2,
    });

    await act(async () => {
      await h.result.current.verifyAndNext();
    });

    expect(h.clearRetainedSnapshot).toHaveBeenCalledWith(2);
    expect(applyUpdater(h.setSelectedId, 2)).toBeNull();
    expect(applyUpdater(h.setPendingLocateId, 2)).toBeNull();
    expect(h.setSelectedId).not.toHaveBeenCalledWith(2);
    expect(h.adoptLease).not.toHaveBeenCalled();
    expect(apiMocks.datasetItems).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith('暂无空闲待标图片');
  });

  it('releases the claimed lease and ignores the result when the sequence is stale', async () => {
    const items = [makeItem(1), makeItem(2)];
    const staleClaim = makeItem(9);
    let resolveClaim!: (value: unknown) => void;
    apiMocks.claimNextItem.mockReturnValue(
      new Promise((resolve) => {
        resolveClaim = resolve;
      }),
    );
    apiMocks.datasetItems.mockResolvedValue({
      ok: true,
      dataset: {},
      total_all: 2,
      total_matched: 2,
      items: [],
    });
    const h = setupNavigation({ activeItem: items[0], items, currentIdx: 0 });

    let pending!: Promise<void>;
    await act(async () => {
      pending = h.result.current.verifyAndNext();
      await Promise.resolve();
    });
    expect(apiMocks.claimNextItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      void h.result.current.changePage(PAGE_SIZE, 'first');
      await Promise.resolve();
    });

    await act(async () => {
      resolveClaim({ ok: true, empty: false, item: staleClaim });
      await pending;
    });

    expect(apiMocks.releaseItem).toHaveBeenCalledWith({
      itemId: staleClaim.id,
      clientSessionId: 'sid',
    });
    expect(h.adoptLease).not.toHaveBeenCalled();
    expect(h.setSelectedId).not.toHaveBeenCalledWith(staleClaim.id);
    expect(h.clearRetainedSnapshot).toHaveBeenCalledWith(1);
  });
});

describe('review-queue verifyAndNext fallback', () => {
  it('falls back to the next visible row when the in_review queue is empty', async () => {
    const items = [makeItem(1, 'in_review'), makeItem(2, 'in_review')];
    apiMocks.claimNextItem.mockResolvedValue({ ok: true, empty: true, item: null });
    const h = setupNavigation({
      activeItem: items[0],
      items,
      currentIdx: 0,
      totalMatched: 2,
      statusFilter: 'in_review',
    });

    await act(async () => {
      await h.result.current.verifyAndNext();
    });

    expect(h.reviewMut.mutateAsync).toHaveBeenCalledWith({
      itemId: 1,
      decision: 'approved',
      preserveRetained: true,
    });
    expect(h.submitMut.mutateAsync).not.toHaveBeenCalled();
    expect(apiMocks.claimNextItem).toHaveBeenCalledWith({
      datasetId: 'ds1',
      clientSessionId: 'sid',
      excludeItemId: 1,
      status: 'in_review',
      afterId: 1,
    });
    expect(h.setSelectedId).toHaveBeenCalledWith(2);
    expect(h.setStatusFilter).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalledWith('暂无空闲待标图片');
  });

  it('keeps the current filter when review approval finds an empty queue', async () => {
    const items = [makeItem(1, 'in_review'), makeItem(2, 'pending')];
    apiMocks.claimNextItem.mockResolvedValue({ ok: true, empty: true, item: null });
    const h = setupNavigation({
      activeItem: items[0],
      items,
      currentIdx: 0,
      totalMatched: 2,
      statusFilter: '',
    });

    await act(async () => {
      await h.result.current.verifyAndNext();
    });

    expect(apiMocks.claimNextItem).toHaveBeenCalledWith({
      datasetId: 'ds1',
      clientSessionId: 'sid',
      excludeItemId: 1,
      status: 'in_review',
      afterId: 1,
    });
    expect(h.setStatusFilter).not.toHaveBeenCalled();
    expect(h.setSelectedId).toHaveBeenCalledWith(2);
  });
});

describe('advanceToNextAvailable shared callers', () => {
  it('keeps clearing selection on empty queue when fallback is not requested', async () => {
    const items = [makeItem(1), makeItem(2)];
    apiMocks.claimNextItem.mockResolvedValue({ ok: true, empty: true, item: null });
    const h = setupNavigation({ activeItem: items[0], items, currentIdx: 0 });

    await act(async () => {
      await h.result.current.advanceToNextAvailable(1, 'pending');
    });

    expect(applyUpdater(h.setSelectedId, 1)).toBeNull();
    expect(h.setSelectedId).not.toHaveBeenCalledWith(2);
    expect(apiMocks.datasetItems).not.toHaveBeenCalled();
  });

  it('claims the next item inside the requested review queue', async () => {
    const items = [makeItem(1, 'in_review')];
    const claimed = makeItem(5, 'in_review');
    apiMocks.claimNextItem.mockResolvedValue({ ok: true, empty: false, item: claimed });
    const h = setupNavigation({
      activeItem: items[0],
      items,
      currentIdx: 0,
      totalMatched: 1,
      statusFilter: '',
    });

    await act(async () => {
      await h.result.current.advanceToNextAvailable(1, 'in_review', 'in_review');
    });

    expect(h.setStatusFilter).toHaveBeenCalledWith('in_review');
    expect(h.adoptLease).toHaveBeenCalledWith(5, claimed);
    expect(h.setSelectedId).toHaveBeenCalledWith(5);
  });
});

describe('approved items selected through navigation', () => {
  it('selects a known approved row without claiming and releases any local held lease', async () => {
    const items = [makeItem(1), makeItem(2, 'approved')];
    const h = setupNavigation({ activeItem: items[0], items, currentIdx: 0 });
    h.isLeaseHeldFor.mockImplementation((id: number) => id === 2);

    await act(async () => {
      await h.result.current.switchToItem(2);
    });

    expect(apiMocks.claimItem).not.toHaveBeenCalled();
    expect(h.clearLease).toHaveBeenCalledWith(2);
    expect(apiMocks.releaseItem).toHaveBeenCalledWith({ itemId: 2, clientSessionId: 'sid' });
    expect(h.releaseLeaseForSwitch).toHaveBeenCalledWith(2, 1);
    expect(h.adoptLease).not.toHaveBeenCalled();
    expect(h.setSelectedId).toHaveBeenCalledWith(2);
  });

  it('releases a granted claim when the claim response reveals an approved target', async () => {
    const items = [makeItem(1), makeItem(2)];
    apiMocks.claimItem.mockResolvedValue({ ok: true, item: makeItem(2, 'approved') });
    const h = setupNavigation({ activeItem: items[0], items, currentIdx: 0 });

    await act(async () => {
      await h.result.current.switchToItem(2);
    });

    expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
    expect(apiMocks.releaseItem).toHaveBeenCalledWith({ itemId: 2, clientSessionId: 'sid' });
    expect(h.adoptLease).not.toHaveBeenCalled();
    expect(h.releaseLeaseForSwitch).toHaveBeenCalledWith(2, 1);
    expect(h.setSelectedId).toHaveBeenCalledWith(2);
  });

  it('ignores a stale approved claim response after a newer navigation sequence', async () => {
    const items = [makeItem(1), makeItem(2), makeItem(3)];
    let resolveApproved!: (value: unknown) => void;
    apiMocks.claimItem.mockImplementation(({ itemId }: { itemId: number }) => {
      if (itemId === 2) {
        return new Promise((resolve) => {
          resolveApproved = resolve;
        });
      }
      return Promise.resolve({ ok: true, item: items.find((it) => it.id === itemId) });
    });
    const h = setupNavigation({ activeItem: items[0], items, currentIdx: 0 });

    let pending2!: Promise<void>;
    await act(async () => {
      pending2 = h.result.current.switchToItem(2);
      await Promise.resolve();
    });
    expect(apiMocks.claimItem).toHaveBeenCalledWith({ itemId: 2, clientSessionId: 'sid' });

    await act(async () => {
      await h.result.current.switchToItem(3);
    });
    expect(h.adoptLease).toHaveBeenCalledWith(3, items[2]);
    expect(h.setSelectedId).toHaveBeenCalledWith(3);

    await act(async () => {
      resolveApproved({ ok: true, item: { ...items[1], status: 'approved' } });
      await pending2;
    });

    // The stale approved response must not run activateViewOnly against the current item, and
    // its newly granted lease is released because nobody holds item 2.
    expect(apiMocks.releaseItem).toHaveBeenCalledWith({ itemId: 2, clientSessionId: 'sid' });
    expect(h.adoptLease).toHaveBeenCalledTimes(1);
    expect(h.setSelectedId).toHaveBeenCalledTimes(1);
    expect(h.setSelectedId).toHaveBeenCalledWith(3);
    expect(h.releaseLeaseForSwitch).toHaveBeenCalledTimes(1);
    expect(h.releaseLeaseForSwitch).toHaveBeenCalledWith(3, 1);
  });

  it('skips claiming approved targets returned by page navigation', async () => {
    const items = [makeItem(1)];
    const approved = makeItem(9, 'approved');
    apiMocks.datasetItems.mockResolvedValue({
      ok: true,
      dataset: {},
      total_all: PAGE_SIZE + 1,
      total_matched: PAGE_SIZE + 1,
      items: [approved],
    });
    const h = setupNavigation({ activeItem: items[0], items, currentIdx: 0, totalMatched: PAGE_SIZE + 1 });

    await act(async () => {
      await h.result.current.changePage(PAGE_SIZE, 'first');
    });

    expect(apiMocks.datasetItems).toHaveBeenCalledTimes(1);
    expect(apiMocks.claimItem).not.toHaveBeenCalled();
    expect(apiMocks.releaseItem).not.toHaveBeenCalled();
    expect(h.releaseLeaseForSwitch).toHaveBeenCalledWith(9, 1);
    expect(h.adoptLease).not.toHaveBeenCalled();
    expect(h.setPageOffset).toHaveBeenCalledWith(PAGE_SIZE);
    expect(h.setSelectedId).toHaveBeenCalledWith(9);
  });
});

describe('dirty-draft navigation guards', () => {
  it('still guards dirty manual switches when read-only is transient revalidation', async () => {
    const items = [makeItem(1), makeItem(2)];
    const h = setupNavigation({
      activeItem: items[0],
      items,
      isDirty: true,
      autoSave: false,
      lockedByOther: true,
      draftLockedByOther: false,
    });

    await act(async () => {
      await h.result.current.switchToItem(2);
    });
    expect(h.setPendingSwitchId).toHaveBeenCalledWith(2);
    expect(apiMocks.claimItem).not.toHaveBeenCalled();

    await act(async () => {
      await h.result.current.handleStatusFilterChange('in_review');
    });
    expect(h.notify).toHaveBeenCalledWith('当前有未保存修改，请先保存或放弃后再切换筛选');

    await act(async () => {
      await h.result.current.changePage(PAGE_SIZE, 'first');
    });
    expect(h.notify).toHaveBeenCalledWith('当前有未保存修改，请先保存或放弃后再翻页');

    await act(async () => {
      await h.result.current.claimNextAndSelect();
    });
    expect(h.notify).toHaveBeenCalledWith('当前有未保存修改，请先保存或放弃后再领取下一张');
  });

  it('flushes dirty drafts before switching during transient revalidation when autosave is on', async () => {
    const items = [makeItem(1), makeItem(2)];
    apiMocks.claimItem.mockResolvedValue({ ok: true, item: items[1] });
    const h = setupNavigation({
      activeItem: items[0],
      items,
      isDirty: true,
      autoSave: true,
      lockedByOther: true,
      draftLockedByOther: false,
    });

    await act(async () => {
      await h.result.current.switchToItem(2);
    });

    expect(h.saveDraftNow).toHaveBeenCalledWith(true, true);
    expect(apiMocks.claimItem).toHaveBeenCalledWith({ itemId: 2, clientSessionId: 'sid' });
    expect(h.adoptLease).toHaveBeenCalledWith(2, items[1]);
  });

  it('bypasses the dirty guard only for an actual other-lock', async () => {
    const items = [makeItem(1), makeItem(2)];
    apiMocks.claimItem.mockResolvedValue({ ok: true, item: items[1] });
    const h = setupNavigation({
      activeItem: items[0],
      items,
      isDirty: true,
      autoSave: false,
      lockedByOther: true,
      draftLockedByOther: true,
    });

    await act(async () => {
      await h.result.current.switchToItem(2);
    });

    expect(h.setPendingSwitchId).not.toHaveBeenCalled();
    expect(h.saveDraftNow).not.toHaveBeenCalled();
    expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
    expect(h.adoptLease).toHaveBeenCalledWith(2, items[1]);
  });
});
