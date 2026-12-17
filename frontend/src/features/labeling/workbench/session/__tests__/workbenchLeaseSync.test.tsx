// @vitest-environment jsdom
import { useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import type { NavigateFunction } from 'react-router-dom';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../../../../../api/client';
import type { DatasetItemsResponse } from '../../../../../api/client';
import type { DatasetInfo, DatasetItem, MeResponse } from '../../../../../api/types';
import { useWorkbenchState } from '..';
import type { WorkbenchState, WorkbenchLease } from '..';
import { useWorkbenchLease } from '..';
import { useWorkbenchDataset, workbenchItemsQueryKey } from '../../dataset';
import type { WorkbenchDataset } from '../../dataset';
import { useDraftRuntime } from '../../draft';
import type { AnnotationMutations } from '../../draft';
import { useWorkbenchHeaderActions } from '../../navigation';

const apiMocks = vi.hoisted(() => ({
  datasetItems: vi.fn(),
  claimItem: vi.fn(),
  releaseItem: vi.fn(),
}));

vi.mock('../../../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      datasetItems: apiMocks.datasetItems,
      claimItem: apiMocks.claimItem,
      releaseItem: apiMocks.releaseItem,
    },
  };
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
  permissions: {},
  token_scopes: [],
};

const DATASET: DatasetInfo = {
  id: 'ds1',
  name: 'Lease test dataset',
  description: '',
  task_type: 'yolo',
  classes: [{ id: 0, name: 'cat', label: 'cat', color: [255, 0, 0, 255] }],
  total_items: 1,
  status_counts: {},
  zip_filename: '',
  zip_size_bytes: 0,
  zip_sha256: '',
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

function makeResponse(items: DatasetItem[], dataset: DatasetInfo = DATASET): DatasetItemsResponse {
  return {
    ok: true,
    dataset,
    total_all: items.length,
    total_matched: items.length,
    items,
  };
}

interface HarnessHandle {
  state: WorkbenchState;
  dataset: WorkbenchDataset;
  session: WorkbenchLease;
  editBlocked: boolean;
}

function useTestWorkbench(notify: (msg: string) => void, datasetId = 'ds1'): HarnessHandle {
  const qc = useQueryClient();
  const state = useWorkbenchState(1);
  const runtime = useDraftRuntime('sid');
  const dataset = useWorkbenchDataset({
    state,
    datasetId,
    clientSessionId: 'sid',
    qc,
  });
  const session = useWorkbenchLease({
    datasetId,
    clientSessionId: 'sid',
    meLogin: ME.login,
    selectedId: state.selectedId,
    setSelectedId: state.setSelectedId,
    pendingLocateId: state.pendingLocateId,
    pageActiveItem: dataset.pageActiveItem,
    items: dataset.items,
    hasItemsPage: dataset.hasItemsPage,
    isDirty: state.isDirty,
    notify,
    patchPageItem: dataset.patchItemInCache,
    onServerVersion: runtime.noteServerVersion,
  });
  useEffect(() => {
    state.setImgLoadState('ready');
  }, [state.setImgLoadState]);
  const readOnly = session.annotationReadOnly;
  const editBlocked = readOnly || (session.activeItem !== undefined && state.imgLoadState !== 'ready');
  return { state, dataset, session, editBlocked };
}

function LeaseSyncHarness({
  handleRef,
  notify,
  datasetId = 'ds1',
}: {
  handleRef: MutableRefObject<HarnessHandle | null>;
  notify: (msg: string) => void;
  datasetId?: string;
}) {
  const handle = useTestWorkbench(notify, datasetId);
  useEffect(() => {
    handleRef.current = handle;
  });
  return null;
}

function renderWorkbench(datasetId = 'ds1') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const notify = vi.fn();
  const handleRef: MutableRefObject<HarnessHandle | null> = { current: null };
  const tree = (nextId: string) => (
    <QueryClientProvider client={qc}>
      <LeaseSyncHarness handleRef={handleRef} notify={notify} datasetId={nextId} />
    </QueryClientProvider>
  );
  const rendered = render(tree(datasetId));
  return {
    qc,
    notify,
    handleRef,
    rerenderDataset: (nextId: string) => rendered.rerender(tree(nextId)),
  };
}

function setPage(qc: QueryClient, items: DatasetItem[], datasetId = 'ds1') {
  act(() => {
    qc.setQueryData(
      workbenchItemsQueryKey(datasetId, '', 0, 'sid'),
      makeResponse(items, datasetId === 'ds1' ? DATASET : { ...DATASET, id: datasetId }),
    );
  });
}

function captureHeartbeat() {
  const realSetInterval = window.setInterval.bind(window);
  let heartbeat: (() => void) | null = null;
  vi.spyOn(window, 'setInterval').mockImplementation(
    ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 60_000) {
        heartbeat = handler as () => void;
        return 999_999;
      }
      return realSetInterval(handler, timeout, ...args);
    }) as unknown as typeof window.setInterval,
  );
  return () => heartbeat;
}

async function flushTicks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitForActiveItem(handleRef: MutableRefObject<HarnessHandle | null>, id = 1) {
  await waitFor(() => {
    expect(handleRef.current?.session.activeItem?.id).toBe(id);
  });
}

async function waitForInitialLease(handleRef: MutableRefObject<HarnessHandle | null>) {
  await waitForActiveItem(handleRef);
  await waitFor(() => {
    expect(apiMocks.claimItem).toHaveBeenCalled();
  });
  await waitFor(() => {
    expect(handleRef.current?.session.hasLease).toBe(true);
  });
  // Let any in-flight claim (claim effect + poll sync on initial selection) settle.
  await flushTicks();
}

describe('workbench retained snapshot and lease verification', () => {
  beforeEach(() => {
    apiMocks.datasetItems.mockReset();
    apiMocks.claimItem.mockReset();
    apiMocks.releaseItem.mockReset();
    apiMocks.releaseItem.mockResolvedValue({ ok: true, item: makeItem() });
    apiMocks.claimItem.mockImplementation(async ({ itemId }: { itemId: number }) => {
      const item = makeItem({ id: itemId, lock_owner: ME.login, lock_session_id: 'sid', lock_expires_at: 9999999999 });
      return { ok: true, item };
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('keeps the retained snapshot after a page-backed clear, then keeps it read-only until verified', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef } = renderWorkbench();
    await waitForActiveItem(handleRef);
    await waitFor(() => {
      expect(handleRef.current?.state.imgLoadState).toBe('ready');
    });
    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(true);
    });
    await flushTicks();

    // Saving a draft while the item is still on the page clears the snapshot, but must not
    // suppress the snapshot once polling later drops the item from the page (P0 regression).
    act(() => {
      handleRef.current!.session.clearRetainedSnapshot(1);
    });
    expect(handleRef.current!.session.retainedItem).toBeUndefined();

    let resolveClaim!: (value: { ok: boolean; item: DatasetItem }) => void;
    apiMocks.claimItem.mockClear();
    apiMocks.claimItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClaim = resolve;
        }),
    );

    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.session.retainedItem?.id).toBe(1);
    });
    expect(handleRef.current!.session.isRetainedActive).toBe(true);
    expect(handleRef.current!.session.activeItem?.id).toBe(1);
    expect(handleRef.current!.session.retainedReadOnly).toBe(true);
    expect(handleRef.current!.editBlocked).toBe(true);
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      resolveClaim({
        ok: true,
        item: makeItem({ lock_owner: ME.login, lock_session_id: 'sid', lock_expires_at: 9999999999 }),
      });
    });
    await waitFor(() => {
      expect(handleRef.current?.session.retainedLeaseVerifiedId).toBe(1);
    });
    expect(handleRef.current!.session.retainedReadOnly).toBe(false);
    expect(handleRef.current!.editBlocked).toBe(false);
  });

  it('does not re-claim or clear the release marker when a handed-off item becomes retained', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench();
    await waitForInitialLease(handleRef);

    // Simulate a successful submit/review: lease released and the item marked intentional.
    act(() => {
      handleRef.current!.session.markIntentionalRelease(1);
      handleRef.current!.session.clearLease(1);
    });
    await flushTicks();
    apiMocks.claimItem.mockClear();

    const reviewed = makeItem({ status: 'in_review' });
    setPage(qc, [reviewed]);
    await waitFor(() => {
      expect(handleRef.current?.session.activeItem?.status).toBe('in_review');
    });
    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.session.isRetainedActive).toBe(true);
    });
    await flushTicks();

    expect(apiMocks.claimItem).not.toHaveBeenCalled();
    expect(handleRef.current!.session.isIntentionallyReleased(1)).toBe(true);
    expect(handleRef.current!.session.retainedLeaseVerifiedId).toBeNull();
    expect(handleRef.current!.session.retainedReadOnly).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps a page-backed handed-off item read-only while it remains on the page', async () => {
    apiMocks.datasetItems.mockResolvedValue(makeResponse([makeItem()]));
    const { qc, handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);

    act(() => {
      handleRef.current!.session.markIntentionalRelease(1);
      handleRef.current!.session.clearLease(1);
    });
    await flushTicks();
    apiMocks.claimItem.mockClear();

    const reviewed = makeItem({ status: 'in_review', lock_owner: '', lock_session_id: '' });
    setPage(qc, [reviewed]);
    await waitFor(() => {
      expect(handleRef.current?.session.activeItem?.status).toBe('in_review');
    });
    await waitFor(() => {
      expect(handleRef.current?.session.leaseState).toBe('released');
    });
    expect(handleRef.current!.editBlocked).toBe(true);
    expect(apiMocks.claimItem).not.toHaveBeenCalled();
  });

  it('verifies a pending retained snapshot with the server before making it editable', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);

    let resolveClaim!: (value: { ok: boolean; item: DatasetItem }) => void;
    apiMocks.claimItem.mockClear();
    apiMocks.claimItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClaim = resolve;
        }),
    );

    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.session.isRetainedActive).toBe(true);
    });
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
    });
    // A retained off-page snapshot is never trusted from an existing local lease belief: it is
    // verified with the server before becoming editable.
    expect(handleRef.current!.session.retainedReadOnly).toBe(true);
    expect(handleRef.current!.session.retainedLeaseVerifiedId).toBeNull();

    await act(async () => {
      resolveClaim({
        ok: true,
        item: makeItem({ lock_owner: ME.login, lock_session_id: 'sid', lock_expires_at: 9999999999 }),
      });
    });
    await waitFor(() => {
      expect(handleRef.current?.session.retainedLeaseVerifiedId).toBe(1);
    });
    expect(handleRef.current!.session.retainedReadOnly).toBe(false);
  });

  it('reports a non-409 verification failure instead of swallowing it, and stays read-only', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench();
    await waitForInitialLease(handleRef);

    apiMocks.claimItem.mockReset();
    apiMocks.claimItem.mockRejectedValue(new ApiError('server failed', 500, { error: 'internal' }));

    act(() => {
      handleRef.current!.session.markLockedByOther(
        { owner: 'stale-owner', sameUserOtherTab: false, expiresAt: 1 },
        1,
      );
      qc.setQueryData(workbenchItemsQueryKey('ds1', '', 0, 'sid'), makeResponse([]));
    });
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('租约校验失败，请检查网络或稍后重试');
    });
    expect(handleRef.current!.session.retainedLeaseVerifiedId).toBeNull();
    expect(handleRef.current!.session.retainedReadOnly).toBe(true);
    expect(handleRef.current!.session.lockState).toBeNull();
  });

  it('distinguishes a 404 verification failure from a transient network/server failure', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench();
    await waitForInitialLease(handleRef);

    apiMocks.claimItem.mockReset();
    apiMocks.claimItem.mockRejectedValue(new ApiError('not found', 404, { error: 'item_not_found' }));

    setPage(qc, []);
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('样本不存在或已被删除，租约校验失败');
    });
    expect(handleRef.current!.session.retainedReadOnly).toBe(true);
    expect(handleRef.current!.session.leaseInvalid).toBe(true);
    expect(handleRef.current!.session.needsRevalidation).toBe(false);
    expect(handleRef.current!.session.leaseState).toBe('released');
  });

  it('turns a 409 item_locked verification into a read-only lock state and keeps the snapshot read-only', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench();
    await waitForInitialLease(handleRef);

    apiMocks.claimItem.mockReset();
    apiMocks.claimItem.mockRejectedValue(
      new ApiError('locked', 409, {
        error: 'item_locked',
        lock_owner: 'bob',
        same_user_other_tab: false,
        lock_expires_at: 9999999999,
      }),
    );

    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.session.lockState?.owner).toBe('bob');
    });
    expect(handleRef.current!.session.retainedLeaseVerifiedId).toBeNull();
    expect(handleRef.current!.session.retainedReadOnly).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });
});


interface HeaderHarnessHandle extends HarnessHandle {
  header: ReturnType<typeof useWorkbenchHeaderActions>;
  releaseCalls: Array<{ id: number; force?: boolean }>;
}

function HeaderActionHarness({
  handleRef,
  notify,
}: {
  handleRef: MutableRefObject<HeaderHarnessHandle | null>;
  notify: (msg: string) => void;
}) {
  const handle = useTestWorkbench(notify);
  const qc = useQueryClient();
  const navigateRef = useRef<NavigateFunction>((() => {}) as NavigateFunction);
  const releaseCallsRef = useRef<Array<{ id: number; force?: boolean }>>([]);
  const releaseMutRef = useRef({
    mutateAsync: async (opts: { id: number; force?: boolean }) => {
      releaseCallsRef.current.push(opts);
    },
  });
  const noopMutRef = useRef({ mutateAsync: async () => ({}) });
  const draftAccessRef = useRef({
    read: () => handle.state.draft,
    write: () => {},
    bumpEditSeq: () => {},
    getEditSeq: () => 0,
  });
  const header = useWorkbenchHeaderActions({
    state: handle.state,
    session: handle.session,
    draftAccess: draftAccessRef.current,
    activeItem: handle.session.activeItem,
    datasetId: 'ds1',
    clientSessionId: 'sid',
    isDirty: handle.state.isDirty,
    autoSave: handle.state.autoSave,
    lockedByOther: handle.session.lockedByOther,
    canReview: handle.session.activeItem?.status === 'in_review',
    navigate: navigateRef.current,
    qc,
    submitMut: noopMutRef.current as unknown as AnnotationMutations['submitMut'],
    reviewMut: noopMutRef.current as unknown as AnnotationMutations['reviewMut'],
    releaseMut: releaseMutRef.current as unknown as AnnotationMutations['releaseMut'],
    handleSubmitError: () => false,
    saveDraftNow: async () => true,
    advanceToNextAvailable: async () => {},
    notify,
  });
  useEffect(() => {
    handleRef.current = { ...handle, header, releaseCalls: releaseCallsRef.current };
  });
  return null;
}

function renderHeaderWorkbench() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const notify = vi.fn();
  const handleRef: MutableRefObject<HeaderHarnessHandle | null> = { current: null };
  render(
    <QueryClientProvider client={qc}>
      <HeaderActionHarness handleRef={handleRef} notify={notify} />
    </QueryClientProvider>,
  );
  return { qc, notify, handleRef };
}

describe('workbench lease Phase 0 scenarios', () => {
  beforeEach(() => {
    apiMocks.datasetItems.mockReset();
    apiMocks.claimItem.mockReset();
    apiMocks.releaseItem.mockReset();
    apiMocks.releaseItem.mockResolvedValue({ ok: true, item: makeItem() });
    apiMocks.claimItem.mockImplementation(async ({ itemId }: { itemId: number }) => {
      const item = makeItem({ id: itemId, lock_owner: ME.login, lock_session_id: 'sid', lock_expires_at: 9999999999 });
      return { ok: true, item };
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('reclaims an item after an intentional release when it is selected again', async () => {
    const item1 = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item1]));
    const { qc, handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);

    act(() => {
      handleRef.current!.session.markIntentionalRelease(1);
      handleRef.current!.session.clearLease(1);
    });
    await flushTicks();
    apiMocks.claimItem.mockClear();

    const reviewed = makeItem({ status: 'in_review' });
    setPage(qc, [reviewed]);
    await waitFor(() => {
      expect(handleRef.current?.session.activeItem?.status).toBe('in_review');
    });
    await flushTicks();
    expect(apiMocks.claimItem).not.toHaveBeenCalled();
    expect(handleRef.current!.session.hasLease).toBe(false);
    expect(handleRef.current!.session.isIntentionallyReleased(1)).toBe(true);

    const item2 = makeItem({ id: 2, name: 'b.png' });
    setPage(qc, [reviewed, item2]);
    act(() => {
      handleRef.current!.state.setSelectedId(2);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.activeItem?.id).toBe(2);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.isLeaseHeldFor(2)).toBe(true);
    });
    await flushTicks();
    apiMocks.claimItem.mockClear();

    act(() => {
      handleRef.current!.state.setSelectedId(1);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.activeItem?.id).toBe(1);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.isLeaseHeldFor(1)).toBe(true);
    });
    expect(apiMocks.claimItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
    expect(handleRef.current!.session.isIntentionallyReleased(1)).toBe(false);
  });

  it('ignores a late retained verification result after switching items', async () => {
    const item1 = makeItem();
    const item2 = makeItem({ id: 2, name: 'b.png' });
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item1, item2]));
    const { qc, handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);

    let resolveRetained!: (value: { ok: boolean; item: DatasetItem }) => void;
    apiMocks.claimItem.mockClear();
    apiMocks.claimItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetained = resolve;
        }),
    );

    // Polling drops item 1 from the page, turning it into a retained snapshot under verification.
    setPage(qc, [item2]);
    await waitFor(() => {
      expect(handleRef.current?.session.isRetainedActive).toBe(true);
    });
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
    });

    act(() => {
      handleRef.current!.state.setSelectedId(2);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.activeItem?.id).toBe(2);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.isLeaseHeldFor(2)).toBe(true);
    });

    await act(async () => {
      resolveRetained({
        ok: true,
        item: makeItem({ lock_owner: ME.login, lock_session_id: 'sid', lock_expires_at: 9999999999 }),
      });
    });
    await flushTicks();

    expect(handleRef.current!.session.isLeaseHeldFor(2)).toBe(true);
    expect(handleRef.current!.session.retainedLeaseVerifiedId).toBeNull();
    expect(handleRef.current!.session.isRetainedActive).toBe(false);
    expect(apiMocks.releaseItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
  });

  it('takes over the lease after a 409 lock conflict', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef } = renderHeaderWorkbench();
    await waitForInitialLease(handleRef);

    // Another user now owns the item on the page (the same state a 409 item_locked produces).
    setPage(qc, [
      makeItem({ lock_owner: 'bob', lock_session_id: '', lock_expires_at: 9999999999 }),
    ]);
    await waitFor(() => {
      expect(handleRef.current?.session.lockedByOther).toBe(true);
    });
    expect(handleRef.current!.session.lockState?.owner).toBe('bob');
    expect(handleRef.current!.session.hasLease).toBe(false);

    apiMocks.claimItem.mockClear();
    await act(async () => {
      await handleRef.current!.header.forceTakeover();
    });

    expect(handleRef.current!.releaseCalls).toEqual([{ id: 1, force: true }]);
    expect(apiMocks.claimItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
    expect(handleRef.current!.session.lockedByOther).toBe(false);
    expect(handleRef.current!.session.lockState).toBeNull();
    expect(handleRef.current!.session.hasLease).toBe(true);
    expect(handleRef.current!.session.getClaimedItemId()).toBe(1);
  });

  it('recovers after a non-409 lease failure once the item is active again', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench();
    await waitForInitialLease(handleRef);

    apiMocks.claimItem.mockReset();
    apiMocks.claimItem.mockRejectedValue(new ApiError('server failed', 500, { error: 'internal' }));
    setPage(qc, []);
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('租约校验失败，请检查网络或稍后重试');
    });
    expect(handleRef.current!.session.hasLease).toBe(false);
    expect(handleRef.current!.session.retainedReadOnly).toBe(true);
    expect(handleRef.current!.session.lockState).toBeNull();

    apiMocks.claimItem.mockImplementation(async ({ itemId }: { itemId: number }) => ({
      ok: true,
      item: makeItem({ id: itemId, lock_owner: ME.login, lock_session_id: 'sid', lock_expires_at: 9999999999 }),
    }));
    setPage(qc, [item]);
    await waitFor(() => {
      expect(handleRef.current?.session.isRetainedActive).toBe(false);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.isLeaseHeldFor(1)).toBe(true);
    });
    expect(handleRef.current!.session.lockedByOther).toBe(false);
    expect(handleRef.current!.session.lockState).toBeNull();
    expect(handleRef.current!.session.retainedReadOnly).toBe(false);
  });

  it('resets the retained snapshot and lease state when the dataset changes', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockImplementation(async (opts: { datasetId: string }) =>
      opts.datasetId === 'ds1'
        ? makeResponse([item])
        : makeResponse([], { ...DATASET, id: opts.datasetId }),
    );
    const { qc, handleRef, rerenderDataset } = renderWorkbench('ds1');
    await waitForInitialLease(handleRef);

    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.session.isRetainedActive).toBe(true);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.retainedLeaseVerifiedId).toBe(1);
    });
    act(() => {
      handleRef.current!.session.markIntentionalRelease(1);
    });
    expect(handleRef.current!.session.isIntentionallyReleased(1)).toBe(true);
    expect(handleRef.current!.session.retainedItem?.id).toBe(1);

    rerenderDataset('ds2');
    await waitFor(() => {
      expect(handleRef.current?.dataset.dataset?.id).toBe('ds2');
    });
    await flushTicks();

    expect(handleRef.current!.session.retainedItem).toBeUndefined();
    expect(handleRef.current!.session.activeItem).toBeUndefined();
    expect(handleRef.current!.session.hasLease).toBe(false);
    expect(handleRef.current!.session.lockState).toBeNull();
    expect(handleRef.current!.session.retainedLeaseVerifiedId).toBeNull();
    expect(handleRef.current!.session.isIntentionallyReleased(1)).toBe(false);
  });

  it('keeps approved items strictly view-only without claiming a lease', async () => {
    const approved = makeItem({ status: 'approved' });
    apiMocks.datasetItems.mockResolvedValue(makeResponse([approved]));
    const { handleRef } = renderWorkbench();
    await waitForActiveItem(handleRef);
    await flushTicks();

    expect(apiMocks.claimItem).not.toHaveBeenCalled();
    expect(handleRef.current!.session.leaseState).toBe('released');
    expect(handleRef.current!.session.hasLease).toBe(false);
    expect(handleRef.current!.session.annotationReadOnly).toBe(true);
    expect(handleRef.current!.session.annotationReadOnlyReasons).toEqual(['status', 'released']);
    expect(handleRef.current!.session.statusBlocked).toBe(true);
    expect(handleRef.current!.editBlocked).toBe(true);
  });

  it('keeps in_review review-queue claiming while annotation editing stays read-only', async () => {
    const inReview = makeItem({ status: 'in_review' });
    apiMocks.claimItem.mockImplementation(async ({ itemId }: { itemId: number }) => ({
      ok: true,
      item: makeItem({
        id: itemId,
        status: 'in_review',
        lock_owner: ME.login,
        lock_session_id: 'sid',
        lock_expires_at: 9999999999,
      }),
    }));
    apiMocks.datasetItems.mockResolvedValue(makeResponse([inReview]));
    const { handleRef } = renderWorkbench();
    await waitForActiveItem(handleRef);

    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(true);
    });
    await flushTicks();
    expect(apiMocks.claimItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
    expect(handleRef.current!.session.leaseState).toBe('leased');
    expect(handleRef.current!.session.annotationReadOnly).toBe(true);
    expect(handleRef.current!.session.annotationReadOnlyReasons).toEqual(['status']);
    expect(handleRef.current!.session.statusBlocked).toBe(true);
    expect(handleRef.current!.editBlocked).toBe(true);
  });

  it('invalidates the lease into read-only after a transient heartbeat failure and retries safely', async () => {
    const realSetInterval = window.setInterval.bind(window);
    let heartbeat: (() => void) | null = null;
    vi.spyOn(window, 'setInterval').mockImplementation(
      ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (timeout === 60_000) {
          heartbeat = handler as () => void;
          return 999_999;
        }
        return realSetInterval(handler, timeout, ...args);
      }) as unknown as typeof window.setInterval,
    );

    apiMocks.datasetItems.mockResolvedValue(makeResponse([makeItem()]));
    const { handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);
    await waitFor(() => {
      expect(heartbeat).not.toBeNull();
    });
    expect(handleRef.current!.session.annotationReadOnly).toBe(false);

    apiMocks.claimItem.mockRejectedValueOnce(
      new ApiError('network down', 0, { error: 'network_error' }),
    );
    act(() => {
      heartbeat!();
    });
    await waitFor(() => {
      expect(handleRef.current?.session.needsRevalidation).toBe(true);
    });
    expect(handleRef.current!.session.hasLease).toBe(false);
    expect(handleRef.current!.session.leaseState).toBe('released');
    expect(handleRef.current!.session.annotationReadOnly).toBe(true);
    expect(handleRef.current!.editBlocked).toBe(true);

    // Returning to the tab triggers the guarded revalidation retry immediately.
    apiMocks.claimItem.mockClear();
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(true);
    });
    expect(apiMocks.claimItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
    expect(handleRef.current!.session.needsRevalidation).toBe(false);
    expect(handleRef.current!.session.annotationReadOnly).toBe(false);
    expect(handleRef.current!.editBlocked).toBe(false);
  });

  it('ignores a stale heartbeat locked reply for a previous item after switching', async () => {
    const realSetInterval = window.setInterval.bind(window);
    let heartbeat: (() => void) | null = null;
    vi.spyOn(window, 'setInterval').mockImplementation(
      ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (timeout === 60_000) {
          heartbeat = handler as () => void;
          return 999_999;
        }
        return realSetInterval(handler, timeout, ...args);
      }) as unknown as typeof window.setInterval,
    );

    const item1 = makeItem();
    const item2 = makeItem({ id: 2, name: 'b.png' });
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item1, item2]));
    const { handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);
    await waitFor(() => {
      expect(heartbeat).not.toBeNull();
    });

    let rejectHeartbeat!: (err: unknown) => void;
    apiMocks.claimItem.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectHeartbeat = reject;
        }),
    );
    act(() => {
      heartbeat!();
    });
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
    });

    act(() => {
      handleRef.current!.state.setSelectedId(2);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.activeItem?.id).toBe(2);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.isLeaseHeldFor(2)).toBe(true);
    });

    await act(async () => {
      rejectHeartbeat(
        new ApiError('locked', 409, {
          error: 'item_locked',
          lock_owner: 'bob',
          same_user_other_tab: false,
          lock_expires_at: 9999999999,
        }),
      );
    });
    await flushTicks();

    expect(handleRef.current!.session.lockedByOther).toBe(false);
    expect(handleRef.current!.session.lockState).toBeNull();
    expect(handleRef.current!.session.hasLease).toBe(true);
    expect(handleRef.current!.session.getClaimedItemId()).toBe(2);
    expect(handleRef.current!.session.isLeaseHeldFor(2)).toBe(true);
    expect(handleRef.current!.session.annotationReadOnly).toBe(false);
  });

  it('ignores a stale transient heartbeat failure for a previous item after switching', async () => {
    const realSetInterval = window.setInterval.bind(window);
    let heartbeat: (() => void) | null = null;
    vi.spyOn(window, 'setInterval').mockImplementation(
      ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (timeout === 60_000) {
          heartbeat = handler as () => void;
          return 999_999;
        }
        return realSetInterval(handler, timeout, ...args);
      }) as unknown as typeof window.setInterval,
    );

    const item1 = makeItem();
    const item2 = makeItem({ id: 2, name: 'b.png' });
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item1, item2]));
    const { handleRef, notify } = renderWorkbench();
    await waitForInitialLease(handleRef);
    await waitFor(() => {
      expect(heartbeat).not.toBeNull();
    });

    let rejectHeartbeat!: (err: unknown) => void;
    apiMocks.claimItem.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectHeartbeat = reject;
        }),
    );
    act(() => {
      heartbeat!();
    });
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
    });

    act(() => {
      handleRef.current!.state.setSelectedId(2);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.activeItem?.id).toBe(2);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.isLeaseHeldFor(2)).toBe(true);
    });

    await act(async () => {
      rejectHeartbeat(new ApiError('network down', 0, { error: 'network_error' }));
    });
    await flushTicks();

    expect(notify).not.toHaveBeenCalled();
    expect(handleRef.current!.session.needsRevalidation).toBe(false);
    expect(handleRef.current!.session.hasLease).toBe(true);
    expect(handleRef.current!.session.isLeaseHeldFor(2)).toBe(true);
    expect(handleRef.current!.session.annotationReadOnly).toBe(false);
  });

  it('releases the server lease when the active item becomes approved', async () => {
    apiMocks.datasetItems.mockResolvedValue(makeResponse([makeItem()]));
    const { qc, handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);
    apiMocks.releaseItem.mockClear();

    setPage(qc, [
      makeItem({
        status: 'approved',
        lock_owner: ME.login,
        lock_session_id: 'sid',
        lock_expires_at: 9999999999,
      }),
    ]);
    await waitFor(() => {
      expect(apiMocks.releaseItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
    });
    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(false);
    });
    expect(handleRef.current!.session.getClaimedItemId()).toBeNull();
    expect(handleRef.current!.session.leaseState).toBe('released');
  });

  it('releases the server lease when an active retained snapshot becomes review-blocked', async () => {
    const inReview = makeItem({
      status: 'in_review',
      lock_owner: ME.login,
      lock_session_id: 'sid',
      lock_expires_at: 9999999999,
    });
    apiMocks.claimItem.mockImplementation(async ({ itemId }: { itemId: number }) => ({
      ok: true,
      item: makeItem({
        id: itemId,
        status: 'in_review',
        lock_owner: ME.login,
        lock_session_id: 'sid',
        lock_expires_at: 9999999999,
      }),
    }));
    apiMocks.datasetItems.mockResolvedValue(makeResponse([inReview]));
    const { qc, handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);
    apiMocks.releaseItem.mockClear();

    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.session.isRetainedActive).toBe(true);
    });
    await waitFor(() => {
      expect(apiMocks.releaseItem).toHaveBeenCalledWith({ itemId: 1, clientSessionId: 'sid' });
    });
    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(false);
    });
    expect(handleRef.current!.session.getClaimedItemId()).toBeNull();
    expect(handleRef.current!.session.leaseState).toBe('released');
  });

  it('skips poll auto-reclaim while revalidation is pending or in flight', async () => {
    const getHeartbeat = captureHeartbeat();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([makeItem()]));
    const { qc, handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);
    await waitFor(() => {
      expect(getHeartbeat()).not.toBeNull();
    });

    apiMocks.claimItem.mockRejectedValueOnce(new ApiError('network down', 0, { error: 'network_error' }));
    act(() => {
      getHeartbeat()!();
    });
    await waitFor(() => {
      expect(handleRef.current?.session.needsRevalidation).toBe(true);
    });

    apiMocks.claimItem.mockClear();
    // Changing lock metadata re-runs poll lock sync while revalidation is still pending.
    setPage(qc, [makeItem({ lock_expires_at: 111 })]);
    await flushTicks();
    expect(apiMocks.claimItem).not.toHaveBeenCalled();

    let resolveReval!: (value: { ok: boolean; item: DatasetItem }) => void;
    apiMocks.claimItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReval = resolve;
        }),
    );
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
    });

    // Another lock sync while the revalidation claim is in flight must not start a second claim.
    setPage(qc, [makeItem({ lock_expires_at: 222 })]);
    await flushTicks();
    expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveReval({
        ok: true,
        item: makeItem({
          lock_owner: ME.login,
          lock_session_id: 'sid',
          lock_expires_at: 9999999999,
        }),
      });
    });
    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(true);
    });
    expect(handleRef.current!.session.needsRevalidation).toBe(false);
    expect(handleRef.current!.session.annotationReadOnly).toBe(false);
  });

  it('ignores a stale poll-claim failure after a newer revalidation success', async () => {
    const getHeartbeat = captureHeartbeat();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([makeItem()]));
    const { qc, handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);
    await waitFor(() => {
      expect(getHeartbeat()).not.toBeNull();
    });

    act(() => {
      handleRef.current!.session.clearLease(1);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(false);
    });

    let rejectPoll!: (err: unknown) => void;
    apiMocks.claimItem.mockClear();
    apiMocks.claimItem.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPoll = reject;
        }),
    );
    setPage(qc, [makeItem({ lock_expires_at: 111 })]);
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
    });

    // A newer lease is held, then a heartbeat failure triggers guarded revalidation.
    act(() => {
      handleRef.current!.session.adoptLease(1);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(true);
    });
    apiMocks.claimItem.mockRejectedValueOnce(new ApiError('network down', 0, { error: 'network_error' }));
    act(() => {
      getHeartbeat()!();
    });
    await waitFor(() => {
      expect(handleRef.current?.session.needsRevalidation).toBe(true);
    });

    // Keep the response's lock fields identical to the page row so the poll effect is not
    // re-run/cancelled and the stale poll rejection genuinely reaches the catch guard.
    apiMocks.claimItem.mockResolvedValueOnce({
      ok: true,
      item: makeItem({ lock_expires_at: 111 }),
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(handleRef.current?.session.hasLease).toBe(true);
    });
    expect(handleRef.current!.session.needsRevalidation).toBe(false);

    await act(async () => {
      rejectPoll(new ApiError('network down', 0, { error: 'network_error' }));
      await Promise.resolve();
    });
    await flushTicks();
    expect(handleRef.current!.session.hasLease).toBe(true);
    expect(handleRef.current!.session.leaseState).toBe('leased');
    expect(handleRef.current!.session.needsRevalidation).toBe(false);
    expect(handleRef.current!.session.annotationReadOnly).toBe(false);
    expect(handleRef.current!.session.isLeaseHeldFor(1)).toBe(true);
  });

  it('treats a 404 during guarded revalidation as terminal without rescheduling', async () => {
    const getHeartbeat = captureHeartbeat();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([makeItem()]));
    const { handleRef } = renderWorkbench();
    await waitForInitialLease(handleRef);
    await waitFor(() => {
      expect(getHeartbeat()).not.toBeNull();
    });

    apiMocks.claimItem.mockRejectedValueOnce(new ApiError('network down', 0, { error: 'network_error' }));
    act(() => {
      getHeartbeat()!();
    });
    await waitFor(() => {
      expect(handleRef.current?.session.needsRevalidation).toBe(true);
    });

    apiMocks.claimItem.mockClear();
    apiMocks.claimItem.mockRejectedValue(new ApiError('not found', 404, { error: 'item_not_found' }));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(handleRef.current?.session.needsRevalidation).toBe(false);
    });
    await waitFor(() => {
      expect(handleRef.current?.session.leaseState).toBe('released');
    });
    expect(handleRef.current!.session.hasLease).toBe(false);
    expect(handleRef.current!.session.leaseInvalid).toBe(true);
    expect(handleRef.current!.session.annotationReadOnly).toBe(true);
    expect(handleRef.current!.editBlocked).toBe(true);
    expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushTicks();
    expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
  });

  it('keeps a terminal 404 initial claim read-only and skips poll auto-reclaim', async () => {
    apiMocks.datasetItems.mockResolvedValue(makeResponse([makeItem()]));
    apiMocks.claimItem.mockRejectedValue(new ApiError('not found', 404, { error: 'item_not_found' }));
    const { qc, handleRef, notify } = renderWorkbench();

    await waitForActiveItem(handleRef);
    await waitFor(() => {
      expect(handleRef.current?.session.leaseInvalid).toBe(true);
    });
    expect(handleRef.current!.session.hasLease).toBe(false);
    expect(handleRef.current!.session.leaseState).toBe('released');
    expect(handleRef.current!.session.annotationReadOnly).toBe(true);
    expect(handleRef.current!.editBlocked).toBe(true);
    expect(notify).toHaveBeenCalledWith('样本不存在或已被删除，租约校验失败');

    apiMocks.claimItem.mockClear();
    // Changing lock metadata re-runs poll lock sync; a terminal missing item must not be re-claimed.
    setPage(qc, [makeItem({ lock_expires_at: 111 })]);
    await flushTicks();
    expect(apiMocks.claimItem).not.toHaveBeenCalled();
    expect(handleRef.current!.session.leaseInvalid).toBe(true);
  });

});

// Keep the mocked module's API object referenced so TypeScript checks the mock target.
void api;
