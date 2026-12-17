// @vitest-environment jsdom
import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatasetInfo, DatasetItem, MeResponse, YoloBox } from '../../../../../api/types';
import type { WorkbenchLease, WorkbenchState } from '../../session';
import { useWorkbenchState } from '../../session';
import {
  useAutosave,
  useDraftRuntime,
  useDraftSync,
} from '..';
import type { Autosave, DraftRuntime } from '..';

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
  name: 'Autosave dataset',
  description: '',
  task_type: 'yolo',
  classes: [{ id: 0, name: 'cat', label: 'cat', color: [255, 0, 0, 255] }],
  total_items: 2,
  status_counts: {},
  zip_filename: '',
  zip_size_bytes: 0,
  zip_sha256: '',
};

function makeItem(id: number, version: number, boxes: YoloBox[] = []): DatasetItem {
  return {
    id,
    dataset_id: 'ds1',
    token: `t${id}`,
    image_token: `img${id}`,
    mask_token: '',
    name: `${id}.png`,
    split: 'train',
    width: 100,
    height: 100,
    status: 'pending',
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes,
    box_count: boxes.length,
    polygons: [],
    polygon_count: 0,
    annotation_version: version,
    annotation_source: 'human',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
  };
}

interface MockSession {
  activeItemRef: MutableRefObject<DatasetItem | undefined>;
  leaseRef: MutableRefObject<number | null>;
  lockedRef: MutableRefObject<boolean>;
  lockStateRef: MutableRefObject<unknown>;
  retainedIdRef: MutableRefObject<number | null>;
  leaseInvalidRef: MutableRefObject<boolean>;
  releaseCalls: Array<{ itemId: number; sid: string }>;
  clearLeaseCalls: Array<number | undefined>;
  markLeaseInvalidCalls: number[];
  markLeaseHeldCalls: number[];
  lockCalls: Array<{ lock: unknown; itemId?: number }>;
  clearRetainedCalls: Array<number | undefined>;
  adoptLease: (itemId: number, item?: DatasetItem) => void;
  setLease: (itemId: number | null) => void;
  setLocked: (locked: boolean) => void;
  setRetained: (itemId: number | null) => void;
  fullSession: WorkbenchLease;
}

function useMockSession(activeItem: DatasetItem | undefined): MockSession {
  const activeItemRef = useRef<DatasetItem | undefined>(activeItem);
  activeItemRef.current = activeItem;
  const leaseRef = useRef<number | null>(null);
  const lockedRef = useRef(false);
  const lockStateRef = useRef<unknown>(null);
  const retainedIdRef = useRef<number | null>(null);
  const leaseInvalidRef = useRef(false);
  const releaseCalls = useRef<Array<{ itemId: number; sid: string }>>([]);
  const clearLeaseCalls = useRef<Array<number | undefined>>([]);
  const markLeaseInvalidCalls = useRef<number[]>([]);
  const markLeaseHeldCalls = useRef<number[]>([]);
  const lockCalls = useRef<Array<{ lock: unknown; itemId?: number }>>([]);
  const clearRetainedCalls = useRef<Array<number | undefined>>([]);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const adoptLease = useCallback((itemId: number) => {
    leaseRef.current = itemId;
    lockedRef.current = false;
    lockStateRef.current = null;
  }, []);
  const setLease = useCallback((itemId: number | null) => {
    leaseRef.current = itemId;
  }, []);
  const setLocked = useCallback((locked: boolean) => {
    lockedRef.current = locked;
  }, []);
  const setRetained = useCallback((itemId: number | null) => {
    retainedIdRef.current = itemId;
  }, []);

  const clearLease = useCallback((itemId?: number) => {
    clearLeaseCalls.current.push(itemId);
    if (itemId === undefined || leaseRef.current === itemId) leaseRef.current = null;
  }, []);
  const markLeaseHeld = useCallback((itemId: number) => {
    markLeaseHeldCalls.current.push(itemId);
    leaseRef.current = itemId;
  }, []);
  const markLeaseInvalid = useCallback((itemId: number) => {
    markLeaseInvalidCalls.current.push(itemId);
    leaseInvalidRef.current = true;
    if (leaseRef.current === itemId) leaseRef.current = null;
  }, []);
  const clearRetainedSnapshot = useCallback((itemId?: number) => {
    clearRetainedCalls.current.push(itemId);
    if (itemId === undefined || retainedIdRef.current === itemId) retainedIdRef.current = null;
  }, []);
  const markLockedByOther = useCallback(
    (lock: unknown, itemId?: number) => {
      lockCalls.current.push({ lock, itemId });
      lockedRef.current = true;
      lockStateRef.current = lock;
      if (itemId === undefined || leaseRef.current === itemId) leaseRef.current = null;
    },
    [],
  );
  const releaseKeepalive = useCallback((itemId: number, sid: string) => {
    releaseCalls.current.push({ itemId, sid });
    if (leaseRef.current === itemId) leaseRef.current = null;
  }, []);

  const session = {
    activeItem,
    retainedItem: undefined,
    isRetainedActive: false,
    activeBuffer: { activeItem, backing: 'page' as const, leaseState: 'leased' as const },
    backing: 'page' as const,
    leaseState: 'leased' as const,
    retainedLeaseVerifiedId: null,
    retainedReadOnly: false,
    lockedByOther: false,
    lockOwnerDisplay: '',
    isSameUserOtherTab: false,
    lockState: null,
    hasLease: true,
    leaseInvalid: leaseInvalidRef.current,
    patchItem: () => {},
    clearRetainedSnapshot,
    markIntentionalRelease: () => {},
    clearLease,
    markLeaseInvalid,
    markLeaseHeld,
    markLockedByOther,
    clearLockState: () => {},
    adoptLease,
    releaseCurrentIfClean: async () => {},
    releaseLeaseForSwitch: () => {},
    releaseKeepalive,
    isLeaseHeld: () => leaseRef.current !== null,
    isMounted: () => mountedRef.current,
    getClaimedItemId: () => leaseRef.current,
    isLeaseHeldFor: (itemId: number) => leaseRef.current === itemId,
    isCurrentItem: (itemId: number) =>
      leaseRef.current !== null ? leaseRef.current === itemId : activeItemRef.current?.id === itemId,
    isActiveItem: (itemId: number) => activeItemRef.current?.id === itemId,
    isIntentionallyReleased: () => false,
  };

  return {
    activeItemRef,
    leaseRef,
    lockedRef,
    lockStateRef,
    retainedIdRef,
    leaseInvalidRef,
    releaseCalls: releaseCalls.current,
    clearLeaseCalls: clearLeaseCalls.current,
    markLeaseInvalidCalls: markLeaseInvalidCalls.current,
    markLeaseHeldCalls: markLeaseHeldCalls.current,
    lockCalls: lockCalls.current,
    clearRetainedCalls: clearRetainedCalls.current,
    adoptLease,
    setLease,
    setLocked,
    setRetained,
    fullSession: session as unknown as WorkbenchLease,
  };
}

interface Handle {
  state: WorkbenchState;
  runtime: DraftRuntime;
  session: MockSession;
  autosave: Autosave;
  fullSession: WorkbenchLease;
}

interface SnapshotOverrides {
  saveBlocked?: boolean;
  needsRevalidation?: boolean;
  leaseHeld?: boolean;
}

function Harness({
  item,
  lockedByOther = false,
  snapshot,
  handleRef,
  notify,
}: {
  item: DatasetItem | undefined;
  lockedByOther?: boolean;
  snapshot?: SnapshotOverrides;
  handleRef: MutableRefObject<Handle | null>;
  notify: (msg: string) => void;
}) {
  const qc = useQueryClient();
  const state = useWorkbenchState(item?.id ?? null);
  const runtime = useDraftRuntime('sid');
  runtime.syncRenderSnapshot({
    activeItem: item,
    dataset: DATASET,
    draft: state.draft,
    isDirty: state.isDirty,
    autoSave: state.autoSave,
    lockedByOther,
    saveBlocked: snapshot?.saveBlocked,
    needsRevalidation: snapshot?.needsRevalidation,
    leaseHeld: snapshot?.leaseHeld,
    datasetId: 'ds1',
  });
  useDraftSync({ state, runtime, activeItem: item, isDirty: state.isDirty });
  const session = useMockSession(item);
  const autosave = useAutosave({
    state,
    runtime,
    session: session.fullSession,
    me: ME,
    qc,
    notify,
  });
  handleRef.current = { state, runtime, session, autosave, fullSession: session.fullSession };
  return null;
}

function renderHarness(
  initialItem: DatasetItem | undefined,
  lockedByOther = false,
  snapshot?: SnapshotOverrides,
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const notify = vi.fn();
  const handleRef: MutableRefObject<Handle | null> = { current: null };
  const tree = (
    item: DatasetItem | undefined,
    locked = lockedByOther,
    snap = snapshot,
  ) => (
    <QueryClientProvider client={qc}>
      <Harness
        item={item}
        lockedByOther={locked}
        snapshot={snap}
        handleRef={handleRef}
        notify={notify}
      />
    </QueryClientProvider>
  );
  const rendered = render(tree(initialItem));
  return {
    qc,
    notify,
    handleRef,
    rerender: (
      next: DatasetItem | undefined,
      locked = lockedByOther,
      snap = snapshot,
    ) => rendered.rerender(tree(next, locked, snap)),
    unmount: () => rendered.unmount(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitForLoaded(handleRef: MutableRefObject<Handle | null>, id: number, version: number) {
  await waitFor(() => {
    expect(handleRef.current?.runtime.loadedItemRef.current).toEqual({ id, ver: version });
  });
}

function setItemDirty(
  handle: Handle,
  box: YoloBox,
  opts: { seq?: number; savedSeq?: number; ackedSeq?: number } = {},
) {
  act(() => {
    handle.state.setDraft({ boxes: [box], polygons: [], brush_masks: [] });
    handle.state.setIsDirty(true);
    handle.runtime.editSeqRef.current = opts.seq ?? 1;
    handle.runtime.savedSeqRef.current = opts.savedSeq ?? 0;
    handle.runtime.ackedSeqRef.current = opts.ackedSeq ?? 0;
  });
}

/** Start a detached save for item 1 whose network promise we control. */
function startDetachedSave(handle: Handle, fetchMock: ReturnType<typeof vi.fn>) {
  const gate = deferred<Response>();
  fetchMock.mockImplementationOnce(() => gate.promise);
  let started = false;
  act(() => {
    started = handle.autosave.saveDraftDetached({ keepalive: false, keepLock: false });
  });
  expect(started).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe('/api/datasets/items/1/annotations');
  return gate;
}

/** Switch the harness from item 1 to item 2 while adopting the new item's lease first. */
async function switchToItem2(
  rendered: ReturnType<typeof renderHarness>,
  item2: DatasetItem,
) {
  act(() => {
    rendered.handleRef.current!.session.adoptLease(2);
  });
  rendered.rerender(item2);
  await waitForLoaded(rendered.handleRef, 2, item2.annotation_version);
}

const BOX: YoloBox = { cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 };
const ITEM2_BOX: YoloBox = { cls: 0, cx: 0.25, cy: 0.25, w: 0.1, h: 0.1 };

describe('useAutosave detached-save item scoping', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('ignores a late successful save from the previous item and does not pollute dirty/seq/version/retained', async () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 2);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    const handleRef = rendered.handleRef;
    await waitForLoaded(handleRef, 1, 1);
    setItemDirty(handleRef.current!, BOX);
    const gate = startDetachedSave(handleRef.current!, fetchMock);
    expect(handleRef.current!.runtime.savedSeqRef.current).toBe(1);

    await switchToItem2(rendered, item2);
    // Mark the new item as dirty with an in-flight sequence already recorded.
    setItemDirty(handleRef.current!, ITEM2_BOX, { seq: 1, savedSeq: 1, ackedSeq: 0 });
    act(() => {
      handleRef.current!.session.setRetained(2);
    });
    const clearRetainedBefore = handleRef.current!.session.clearRetainedCalls.length;

    await act(async () => {
      gate.resolve(makeResponse(200, { version: 7 }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    const handle = handleRef.current!;
    // New item's dirty flag is not cleared by the old item's late success.
    expect(handle.state.isDirty).toBe(true);
    expect(handle.runtime.editSeqRef.current).toBe(1);
    expect(handle.runtime.savedSeqRef.current).toBe(1);
    expect(handle.runtime.ackedSeqRef.current).toBe(0);
    // Version cursor stays on item 2's server version.
    expect(handle.runtime.loadedVersionRef.current).toBe(2);
    expect(handle.runtime.loadedItemRef.current).toEqual({ id: 2, ver: 2 });
    // Lease stays on item 2 and item-scoped retained cleanup is not run for the stale reply.
    expect(handle.session.leaseRef.current).toBe(2);
    expect(handle.session.clearLeaseCalls).not.toContain(2);
    expect(handle.session.clearRetainedCalls.length).toBe(clearRetainedBefore);
    expect(handle.session.retainedIdRef.current).toBe(2);
    expect(handle.state.conflictModal).toBeNull();
    expect(rendered.notify).not.toHaveBeenCalled();
  });

  it('ignores a late 409 version conflict from the previous item (no modal/refresh)', async () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 2);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);
    setItemDirty(rendered.handleRef.current!, BOX);
    const gate = startDetachedSave(rendered.handleRef.current!, fetchMock);

    await switchToItem2(rendered, item2);
    setItemDirty(rendered.handleRef.current!, ITEM2_BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });

    await act(async () => {
      gate.resolve(
        makeResponse(409, {
          error: 'version_conflict',
          server_version: 5,
          item: makeItem(1, 5),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    const handle = rendered.handleRef.current!;
    expect(handle.state.conflictModal).toBeNull();
    expect(handle.state.isDirty).toBe(true);
    expect(handle.runtime.loadedVersionRef.current).toBe(2);
    expect(handle.runtime.savedSeqRef.current).toBe(0);
    expect(handle.runtime.ackedSeqRef.current).toBe(0);
    expect(handle.session.leaseRef.current).toBe(2);
    expect(handle.session.lockedRef.current).toBe(false);
    expect(rendered.notify).not.toHaveBeenCalled();
  });

  it('ignores a late 409 item_locked from the previous item (does not clear the new lease)', async () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 2);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);
    setItemDirty(rendered.handleRef.current!, BOX);
    const gate = startDetachedSave(rendered.handleRef.current!, fetchMock);

    await switchToItem2(rendered, item2);
    setItemDirty(rendered.handleRef.current!, ITEM2_BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });

    await act(async () => {
      gate.resolve(
        makeResponse(409, {
          error: 'item_locked',
          lock_owner: 'bob',
          same_user_other_tab: false,
          lock_expires_at: 9999999999,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    const handle = rendered.handleRef.current!;
    expect(handle.session.leaseRef.current).toBe(2);
    expect(handle.session.lockedRef.current).toBe(false);
    expect(handle.session.lockCalls).toHaveLength(0);
    expect(handle.session.clearLeaseCalls).not.toContain(2);
    expect(handle.state.isDirty).toBe(true);
    expect(rendered.notify).not.toHaveBeenCalled();
  });

  it('ignores a late network failure from the previous item (no seq rollback/notice)', async () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 2);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);
    setItemDirty(rendered.handleRef.current!, BOX);
    const gate = startDetachedSave(rendered.handleRef.current!, fetchMock);

    await switchToItem2(rendered, item2);
    setItemDirty(rendered.handleRef.current!, ITEM2_BOX, { seq: 1, savedSeq: 1, ackedSeq: 0 });

    await act(async () => {
      gate.reject(new Error('network down'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    const handle = rendered.handleRef.current!;
    expect(handle.runtime.savedSeqRef.current).toBe(1);
    expect(handle.runtime.ackedSeqRef.current).toBe(0);
    expect(handle.state.isDirty).toBe(true);
    expect(handle.runtime.pendingNoticeRef.current).toBeNull();
    expect(handle.session.leaseRef.current).toBe(2);
    expect(rendered.notify).not.toHaveBeenCalled();
  });

  it('keeps the new item in-flight marker intact when an older item save settles later', async () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 2);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);
    setItemDirty(rendered.handleRef.current!, BOX);
    const oldGate = startDetachedSave(rendered.handleRef.current!, fetchMock);

    await switchToItem2(rendered, item2);
    setItemDirty(rendered.handleRef.current!, ITEM2_BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });
    const newGate = deferred<Response>();
    fetchMock.mockImplementationOnce(() => newGate.promise);
    let newStarted = false;
    act(() => {
      newStarted = rendered.handleRef.current!.autosave.saveDraftDetached({
        keepalive: false,
        keepLock: false,
      });
    });
    expect(newStarted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/datasets/items/2/annotations');
    const handle = rendered.handleRef.current!;
    const newFlight = handle.runtime.inFlightSaveRef.current;
    expect(newFlight?.itemId).toBe(2);

    await act(async () => {
      oldGate.resolve(makeResponse(200, { version: 9 }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    // Old item's response/finally must not clear or overwrite the new item's in-flight save.
    expect(handle.runtime.inFlightSaveRef.current).toBe(newFlight);
    expect(handle.state.isDirty).toBe(true);
    expect(handle.runtime.ackedSeqRef.current).toBe(0);
    expect(handle.runtime.loadedVersionRef.current).toBe(2);

    await act(async () => {
      newGate.resolve(makeResponse(200, { version: 3 }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(handle.runtime.inFlightSaveRef.current).toBeNull();
    expect(rendered.handleRef.current!.state.isDirty).toBe(false);
    expect(handle.runtime.ackedSeqRef.current).toBe(1);
    expect(handle.runtime.loadedVersionRef.current).toBe(3);
    expect(handle.runtime.loadedItemRef.current).toEqual({ id: 2, ver: 3 });
  });
});

describe('useAutosave cleanup item scoping', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not release the new item lease when a clean item is switched away', async () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 2);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);
    act(() => {
      rendered.handleRef.current!.session.adoptLease(2);
    });
    rendered.rerender(item2);
    await waitForLoaded(rendered.handleRef, 2, 2);
    await flushMicrotasks();

    expect(rendered.handleRef.current!.session.leaseRef.current).toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.handleRef.current!.session.releaseCalls).not.toContainEqual({
      itemId: 2,
      sid: 'sid',
    });
  });

  it('never posts the old item draft to the new item or releases the new lease during a dirty switch cleanup', async () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 2);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);
    setItemDirty(rendered.handleRef.current!, BOX, { seq: 2, savedSeq: 0, ackedSeq: 0 });
    act(() => {
      rendered.handleRef.current!.session.adoptLease(2);
    });
    rendered.rerender(item2);
    await waitForLoaded(rendered.handleRef, 2, 2);
    await flushMicrotasks();

    const handle = rendered.handleRef.current!;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(handle.session.releaseCalls).toEqual([]);
    expect(handle.session.leaseRef.current).toBe(2);
    expect(handle.runtime.loadedVersionRef.current).toBe(2);
    // The cleanup must not mutate the new item state either.
    expect(handle.state.isDirty).toBe(false);
  });

  it('still flushes a dirty item on unmount using the captured current item', async () => {
    const item1 = makeItem(1, 1);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    const gate = deferred<Response>();
    fetchMock.mockImplementationOnce(() => gate.promise);
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);
    setItemDirty(rendered.handleRef.current!, BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });

    rendered.unmount();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/datasets/items/1/annotations');
    const body = JSON.parse(String(init.body));
    expect(body.boxes).toEqual([BOX]);
    expect(body.base_version).toBe(1);
    expect(body.keep_lock).toBe(false);
    expect(body.client_session_id).toBe('sid');
    expect(rendered.handleRef.current!.session.releaseCalls).toEqual([]);

    gate.resolve(makeResponse(200, { version: 2 }));
    await Promise.resolve();
    await Promise.resolve();
  });

  it('still releases a clean item lease on unmount (done behavior)', async () => {
    const item1 = makeItem(1, 1);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);
    act(() => {
      rendered.handleRef.current!.session.adoptLease(1);
    });

    rendered.unmount();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.handleRef.current!.session.releaseCalls).toEqual([
      { itemId: 1, sid: 'sid' },
    ]);
  });

  it('blocks detached saves and cleanup lease release while read-only (lockedByOther)', async () => {
    const item1 = makeItem(1, 1);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1, true);
    await waitForLoaded(rendered.handleRef, 1, 1);
    const handle = rendered.handleRef.current!;
    act(() => {
      handle.session.adoptLease(1);
    });
    setItemDirty(handle, BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });
    let started = true;
    act(() => {
      started = handle.autosave.saveDraftDetached({ keepalive: false, keepLock: false });
    });
    expect(started).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    rendered.unmount();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.handleRef.current!.session.releaseCalls).toEqual([]);
  });
});

describe('useAutosave transient revalidation vs actual other-lock', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('flushes a dirty draft on unmount during transient revalidation without touching lease state', async () => {
    const item1 = makeItem(1, 1);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1, false, {
      saveBlocked: false,
      needsRevalidation: true,
      leaseHeld: false,
    });
    await waitForLoaded(rendered.handleRef, 1, 1);
    setItemDirty(rendered.handleRef.current!, BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });

    rendered.unmount();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/datasets/items/1/annotations');
    const body = JSON.parse(String(init.body));
    expect(body.boxes).toEqual([BOX]);
    expect(body.keep_lock).toBe(false);
    const handle = rendered.handleRef.current!;
    expect(handle.session.markLeaseHeldCalls).toEqual([]);
    expect(handle.session.clearLeaseCalls).toEqual([]);
    expect(handle.session.releaseCalls).toEqual([]);
  });

  it('does not acquire a lock for keepLock detached saves during transient revalidation', async () => {
    const item1 = makeItem(1, 1);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(makeResponse(200, { version: 2, item: makeItem(1, 2) }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1, false, {
      saveBlocked: false,
      needsRevalidation: true,
      leaseHeld: false,
    });
    await waitForLoaded(rendered.handleRef, 1, 1);
    const handle = rendered.handleRef.current!;
    setItemDirty(handle, BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });

    let started = false;
    act(() => {
      started = handle.autosave.saveDraftDetached({ keepalive: false, keepLock: true });
    });
    expect(started).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(body.keep_lock).toBe(false);
    expect(handle.session.markLeaseHeldCalls).toEqual([]);
    expect(handle.session.clearLeaseCalls).toEqual([]);
    await flushMicrotasks();
  });

  it('ignores a detached save from an earlier activation of the same item after A->B->A', async () => {
    const item1 = makeItem(1, 1);
    const item2 = makeItem(2, 2);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    const handleRef = rendered.handleRef;
    await waitForLoaded(handleRef, 1, 1);
    setItemDirty(handleRef.current!, BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });
    const gate = startDetachedSave(handleRef.current!, fetchMock);

    await switchToItem2(rendered, item2);
    act(() => {
      handleRef.current!.session.adoptLease(1);
    });
    rendered.rerender(item1);
    await waitForLoaded(handleRef, 1, 1);
    // Fresh edits on the reactivated item 1.
    setItemDirty(handleRef.current!, ITEM2_BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });
    act(() => {
      handleRef.current!.session.setRetained(1);
    });
    const clearRetainedBefore = handleRef.current!.session.clearRetainedCalls.length;
    const clearLeaseBefore = handleRef.current!.session.clearLeaseCalls.length;

    await act(async () => {
      gate.resolve(makeResponse(200, { version: 9 }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    const handle = handleRef.current!;
    expect(handle.state.isDirty).toBe(true);
    expect(handle.runtime.editSeqRef.current).toBe(1);
    expect(handle.runtime.savedSeqRef.current).toBe(0);
    expect(handle.runtime.ackedSeqRef.current).toBe(0);
    expect(handle.runtime.loadedVersionRef.current).toBe(1);
    expect(handle.runtime.loadedItemRef.current).toEqual({ id: 1, ver: 1 });
    expect(handle.session.leaseRef.current).toBe(1);
    expect(handle.session.clearLeaseCalls.length).toBe(clearLeaseBefore);
    expect(handle.session.clearRetainedCalls.length).toBe(clearRetainedBefore);
    expect(handle.session.retainedIdRef.current).toBe(1);
    expect(rendered.notify).not.toHaveBeenCalled();
  });
});

describe('useAutosave dirty flush and terminal resync guards', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not release the lease when keepalive/leave cannot flush a dirty draft', async () => {
    const item1 = makeItem(1, 1);
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(200, { version: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1, false, { saveBlocked: true });
    await waitForLoaded(rendered.handleRef, 1, 1);
    const handle = rendered.handleRef.current!;
    act(() => {
      handle.session.adoptLease(1);
    });
    setItemDirty(handle, BOX, { seq: 1, savedSeq: 0, ackedSeq: 0 });

    act(() => {
      handle.autosave.flushKeepalive();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(handle.session.releaseCalls).toEqual([]);
    expect(handle.session.leaseRef.current).toBe(1);

    act(() => {
      handle.autosave.flushOnLeave();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rendered.handleRef.current!.session.releaseCalls).toEqual([]);
    expect(rendered.handleRef.current!.session.leaseRef.current).toBe(1);
    expect(rendered.handleRef.current!.state.isDirty).toBe(true);
  });

  it('marks a 404 resync terminal instead of repeatedly claiming the missing item', async () => {
    const item1 = makeItem(1, 1);
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse(404, { ok: false, error: 'item_not_found' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const rendered = renderHarness(item1);
    await waitForLoaded(rendered.handleRef, 1, 1);

    await act(async () => {
      await rendered.handleRef.current!.autosave.resyncActiveItem();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/datasets/items/1/claim');
    const handle = rendered.handleRef.current!;
    expect(handle.session.markLeaseInvalidCalls).toEqual([1]);
    expect(handle.session.leaseInvalidRef.current).toBe(true);
    expect(rendered.notify).toHaveBeenCalledWith('恢复编辑锁失败：样本不存在或已被删除');
    expect(handle.session.leaseRef.current).toBeNull();

    // Re-render so the hook observes the terminal leaseInvalid flag, then resync again.
    rendered.rerender(item1);
    await act(async () => {
      await rendered.handleRef.current!.autosave.resyncActiveItem();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rendered.handleRef.current!.session.markLeaseInvalidCalls).toEqual([1]);
  });
});
