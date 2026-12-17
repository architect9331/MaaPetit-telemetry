// @vitest-environment jsdom
import { useEffect } from 'react';
import type { MutableRefObject } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../../../../../api/client';
import type { DatasetItemsResponse } from '../../../../../api/client';
import type { DatasetInfo, DatasetItem, MeResponse } from '../../../../../api/types';
import { useWorkbenchState } from '../useWorkbenchState';
import type { WorkbenchState } from '../useWorkbenchState';
import { useWorkbenchRefs } from '../../useWorkbenchRefs';
import type { WorkbenchRefs } from '../../useWorkbenchRefs';
import { useWorkbenchDataset } from '../useWorkbenchDataset';
import type { WorkbenchDataset } from '../useWorkbenchDataset';
import { useLeaseSync } from '../useLeaseSync';
import { workbenchItemsQueryKey } from '../../workbenchUtils';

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

function makeResponse(items: DatasetItem[]): DatasetItemsResponse {
  return {
    ok: true,
    dataset: DATASET,
    total_all: items.length,
    total_matched: items.length,
    items,
  };
}

interface HarnessHandle {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  dataset: WorkbenchDataset;
}

function useTestWorkbench(notify: (msg: string) => void): HarnessHandle {
  const qc = useQueryClient();
  const state = useWorkbenchState(1);
  const refs = useWorkbenchRefs('sid');
  const dataset = useWorkbenchDataset({
    state,
    refs,
    datasetId: 'ds1',
    me: ME,
    clientSessionId: 'sid',
    notify,
    qc,
  });
  useEffect(() => {
    state.setImgLoadState('ready');
  }, [state.setImgLoadState]);
  return { state, refs, dataset };
}

function DatasetOnlyHarness({
  handleRef,
  notify,
}: {
  handleRef: MutableRefObject<HarnessHandle | null>;
  notify: (msg: string) => void;
}) {
  const handle = useTestWorkbench(notify);
  useEffect(() => {
    handleRef.current = handle;
  });
  return null;
}

function LeaseSyncHarness({
  handleRef,
  notify,
}: {
  handleRef: MutableRefObject<HarnessHandle | null>;
  notify: (msg: string) => void;
}) {
  const handle = useTestWorkbench(notify);
  useLeaseSync({
    state: handle.state,
    refs: handle.refs,
    activeItem: handle.dataset.activeItem,
    isRetained: handle.dataset.isRetainedActive,
    me: ME,
    clientSessionId: 'sid',
    notify,
  });
  useEffect(() => {
    handleRef.current = handle;
  });
  return null;
}

function renderWorkbench(kind: 'dataset' | 'lease') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const notify = vi.fn();
  const handleRef: MutableRefObject<HarnessHandle | null> = { current: null };
  render(
    <QueryClientProvider client={qc}>
      {kind === 'dataset' ? (
        <DatasetOnlyHarness handleRef={handleRef} notify={notify} />
      ) : (
        <LeaseSyncHarness handleRef={handleRef} notify={notify} />
      )}
    </QueryClientProvider>,
  );
  return { qc, notify, handleRef };
}

function setPage(qc: QueryClient, items: DatasetItem[]) {
  act(() => {
    qc.setQueryData(workbenchItemsQueryKey('ds1', '', 0, 'sid'), makeResponse(items));
  });
}

async function waitForActiveItem(handleRef: MutableRefObject<HarnessHandle | null>, id = 1) {
  await waitFor(() => {
    expect(handleRef.current?.dataset.activeItem?.id).toBe(id);
  });
}

async function waitForInitialLease(handleRef: MutableRefObject<HarnessHandle | null>) {
  await waitForActiveItem(handleRef);
  await waitFor(() => {
    expect(apiMocks.claimItem).toHaveBeenCalled();
  });
  await waitFor(() => {
    expect(handleRef.current?.refs.hasLeaseRef.current).toBe(true);
  });
  // Let any in-flight claim (claim effect + poll sync on initial selection) settle.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('workbench retained snapshot and lease verification', () => {
  beforeEach(() => {
    apiMocks.datasetItems.mockReset();
    apiMocks.claimItem.mockReset();
    apiMocks.releaseItem.mockReset();
    apiMocks.releaseItem.mockResolvedValue({ ok: true, item: makeItem() });
    apiMocks.claimItem.mockImplementation(async (itemId: number) => {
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
    const { qc, handleRef } = renderWorkbench('dataset');
    await waitForActiveItem(handleRef);
    await waitFor(() => {
      expect(handleRef.current?.state.imgLoadState).toBe('ready');
    });

    // Saving a draft while the item is still on the page clears the snapshot, but must not
    // suppress the snapshot once polling later drops the item from the page (P0 regression).
    act(() => {
      handleRef.current!.dataset.clearRetainedSnapshot(1);
    });
    expect(handleRef.current!.dataset.retainedItem).toBeUndefined();

    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.dataset.retainedItem?.id).toBe(1);
    });
    expect(handleRef.current!.dataset.isRetainedActive).toBe(true);
    expect(handleRef.current!.dataset.activeItem?.id).toBe(1);
    expect(handleRef.current!.dataset.retainedReadOnly).toBe(true);
    expect(handleRef.current!.dataset.editBlocked).toBe(true);

    act(() => {
      handleRef.current!.state.setRetainedLeaseVerifiedId(1);
    });
    await waitFor(() => {
      expect(handleRef.current?.dataset.retainedReadOnly).toBe(false);
    });
    expect(handleRef.current!.dataset.editBlocked).toBe(false);
  });

  it('does not re-claim or clear the release marker when a handed-off item becomes retained', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench('lease');
    await waitForInitialLease(handleRef);

    // Simulate a successful submit/review: lease released and the item marked intentional.
    act(() => {
      handleRef.current!.refs.intentionallyReleasedRef.current.add(1);
      handleRef.current!.refs.hasLeaseRef.current = false;
      handleRef.current!.refs.claimedItemIdRef.current = null;
    });
    apiMocks.claimItem.mockClear();

    const reviewed = makeItem({ status: 'in_review' });
    setPage(qc, [reviewed]);
    await waitFor(() => {
      expect(handleRef.current?.dataset.activeItem?.status).toBe('in_review');
    });
    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.dataset.isRetainedActive).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(apiMocks.claimItem).not.toHaveBeenCalled();
    expect(handleRef.current!.refs.intentionallyReleasedRef.current.has(1)).toBe(true);
    expect(handleRef.current!.state.retainedLeaseVerifiedId).toBeNull();
    expect(handleRef.current!.dataset.retainedReadOnly).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it('verifies a pending retained snapshot with the server before making it editable', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef } = renderWorkbench('lease');
    await waitForInitialLease(handleRef);

    // Force a fresh verification path as if the lease belief was lost while off-page.
    act(() => {
      handleRef.current!.refs.hasLeaseRef.current = false;
      handleRef.current!.refs.claimedItemIdRef.current = null;
    });
    let resolveClaim!: (value: { ok: boolean; item: DatasetItem }) => void;
    apiMocks.claimItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClaim = resolve;
        }),
    );
    apiMocks.claimItem.mockClear();

    setPage(qc, []);
    await waitFor(() => {
      expect(handleRef.current?.dataset.isRetainedActive).toBe(true);
    });
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
    });
    expect(handleRef.current!.dataset.retainedReadOnly).toBe(true);
    expect(handleRef.current!.state.retainedLeaseVerifiedId).toBeNull();

    await act(async () => {
      resolveClaim({
        ok: true,
        item: makeItem({ lock_owner: ME.login, lock_session_id: 'sid', lock_expires_at: 9999999999 }),
      });
    });
    await waitFor(() => {
      expect(handleRef.current?.state.retainedLeaseVerifiedId).toBe(1);
    });
    expect(handleRef.current!.dataset.retainedReadOnly).toBe(false);
  });

  it('reports a non-409 verification failure instead of swallowing it, and stays read-only', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench('lease');
    await waitForInitialLease(handleRef);

    act(() => {
      handleRef.current!.refs.hasLeaseRef.current = false;
      handleRef.current!.refs.claimedItemIdRef.current = null;
      handleRef.current!.state.setLockState({
        owner: 'stale-owner',
        sameUserOtherTab: false,
        expiresAt: 1,
      });
    });
    apiMocks.claimItem.mockReset();
    apiMocks.claimItem.mockRejectedValue(new ApiError('server failed', 500, { error: 'internal' }));

    setPage(qc, []);
    await waitFor(() => {
      expect(apiMocks.claimItem).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('租约校验失败，请检查网络或稍后重试');
    });
    expect(handleRef.current!.state.retainedLeaseVerifiedId).toBeNull();
    expect(handleRef.current!.dataset.retainedReadOnly).toBe(true);
    expect(handleRef.current!.state.lockState).toBeNull();
  });

  it('distinguishes a 404 verification failure from a transient network/server failure', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench('lease');
    await waitForInitialLease(handleRef);

    act(() => {
      handleRef.current!.refs.hasLeaseRef.current = false;
      handleRef.current!.refs.claimedItemIdRef.current = null;
    });
    apiMocks.claimItem.mockReset();
    apiMocks.claimItem.mockRejectedValue(new ApiError('not found', 404, { error: 'item_not_found' }));

    setPage(qc, []);
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('样本不存在或已被删除，租约校验失败');
    });
    expect(handleRef.current!.dataset.retainedReadOnly).toBe(true);
  });

  it('turns a 409 item_locked verification into a read-only lock state and keeps the snapshot read-only', async () => {
    const item = makeItem();
    apiMocks.datasetItems.mockResolvedValue(makeResponse([item]));
    const { qc, handleRef, notify } = renderWorkbench('lease');
    await waitForInitialLease(handleRef);

    act(() => {
      handleRef.current!.refs.hasLeaseRef.current = false;
      handleRef.current!.refs.claimedItemIdRef.current = null;
    });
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
      expect(handleRef.current?.state.lockState?.owner).toBe('bob');
    });
    expect(handleRef.current!.state.retainedLeaseVerifiedId).toBeNull();
    expect(handleRef.current!.dataset.retainedReadOnly).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });
});

// Keep the mocked module's API object referenced so TypeScript checks the mock target.
void api;
