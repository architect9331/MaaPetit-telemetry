// @vitest-environment jsdom
import { useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetInfo, DatasetItem } from '../../../../../api/types';
import type { LeasePhase, WorkbenchLease, WorkbenchState } from '../../session';
import { useDraftRuntime } from '..';
import type { DraftRuntime } from '../runtime';
import { useAnnotationMutations } from '../useAnnotationMutations';
import { getErrorScope } from '../conflict';

const apiMocks = vi.hoisted(() => ({
  reviewItem: vi.fn(),
  releaseItem: vi.fn(),
  submitAnnotation: vi.fn(),
  rollbackAnnotation: vi.fn(),
}));

vi.mock('../../../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      reviewItem: apiMocks.reviewItem,
      releaseItem: apiMocks.releaseItem,
      submitAnnotation: apiMocks.submitAnnotation,
      rollbackAnnotation: apiMocks.rollbackAnnotation,
    },
  };
});

const DATASET: DatasetInfo = {
  id: 'ds1',
  name: 'Review dataset',
  description: '',
  task_type: 'yolo',
  classes: [{ id: 0, name: 'cat', label: 'cat', color: [255, 0, 0, 255] }],
  total_items: 2,
  status_counts: {},
  zip_filename: '',
  zip_size_bytes: 0,
  zip_sha256: '',
};

function makeItem(
  id: number,
  status: DatasetItem['status'],
  version = 1,
): DatasetItem {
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
    status,
    lock_owner: '',
    lock_session_id: '',
    lock_expires_at: 0,
    boxes: [],
    box_count: 0,
    polygons: [],
    polygon_count: 0,
    annotation_version: version,
    annotation_source: 'human',
    annotation_author: '',
    review_note: '',
    reviewed_by: '',
  };
}

type Spy = ReturnType<typeof vi.fn>;

function makeSpies() {
  return {
    clearRetainedSnapshot: vi.fn(),
    patchItem: vi.fn(),
    markIntentionalRelease: vi.fn(),
    clearLease: vi.fn(),
    markLeaseHeld: vi.fn(),
    setHistoryOpen: vi.fn(),
    setDraft: vi.fn(),
    setUndoStack: vi.fn(),
    setRedoStack: vi.fn(),
    setSelectedTarget: vi.fn(),
    setHoverTarget: vi.fn(),
    setHoverHandle: vi.fn(),
    setHoverVertex: vi.fn(),
    setHoverEdge: vi.fn(),
    setHiddenKeys: vi.fn(),
    setLockedKeys: vi.fn(),
    setLabelPicker: vi.fn(),
    setIsDirty: vi.fn(),
    setClassError: vi.fn(),
    patchClassesInCache: vi.fn(),
    notify: vi.fn(),
  };
}

type Spies = ReturnType<typeof makeSpies>;

interface HarnessProps {
  item: DatasetItem | undefined;
  spies: Spies;
  handleRef: MutableRefObject<{ runtime: DraftRuntime } | null>;
  leaseState?: LeasePhase;
  leaseHeld?: boolean;
  lockedByOther?: boolean;
  retainedReadOnly?: boolean;
  needsRevalidation?: boolean;
  leaseInvalid?: boolean;
}

const EMPTY_DRAFT = { boxes: [], polygons: [], brush_masks: [] };

function Harness({
  item,
  spies,
  handleRef,
  leaseState = 'leased',
  leaseHeld = true,
  lockedByOther = false,
  retainedReadOnly = false,
  needsRevalidation = false,
  leaseInvalid = false,
}: HarnessProps) {
  const qc = useQueryClient();
  const runtime = useDraftRuntime('sid');
  runtime.syncRenderSnapshot({
    activeItem: item,
    dataset: DATASET,
    draft: EMPTY_DRAFT,
    isDirty: false,
    autoSave: true,
    lockedByOther,
    datasetId: 'ds1',
  });

  useEffect(() => {
    if (!item) {
      runtime.loadedItemRef.current = null;
      runtime.loadedVersionRef.current = 0;
      return;
    }
    runtime.loadedItemRef.current = { id: item.id, ver: item.annotation_version };
    runtime.loadedVersionRef.current = item.annotation_version;
  }, [item, runtime]);

  const itemRef = useRef<DatasetItem | undefined>(item);
  const claimedRef = useRef<number | null>(null);
  const heldRef = useRef<number | null>(null);
  itemRef.current = item;
  claimedRef.current = leaseState === 'leased' && leaseHeld ? item?.id ?? null : null;
  heldRef.current = leaseHeld ? item?.id ?? null : null;

  const state = {
    setHistoryOpen: spies.setHistoryOpen,
    setDraft: spies.setDraft,
    setUndoStack: spies.setUndoStack,
    setRedoStack: spies.setRedoStack,
    setSelectedTarget: spies.setSelectedTarget,
    setHoverTarget: spies.setHoverTarget,
    setHoverHandle: spies.setHoverHandle,
    setHoverVertex: spies.setHoverVertex,
    setHoverEdge: spies.setHoverEdge,
    setHiddenKeys: spies.setHiddenKeys,
    setLockedKeys: spies.setLockedKeys,
    setLabelPicker: spies.setLabelPicker,
    setIsDirty: spies.setIsDirty,
    setClassError: spies.setClassError,
  } as unknown as WorkbenchState;

  const session = {
    clearRetainedSnapshot: spies.clearRetainedSnapshot,
    patchItem: spies.patchItem,
    markIntentionalRelease: spies.markIntentionalRelease,
    clearLease: spies.clearLease,
    markLeaseHeld: spies.markLeaseHeld,
    isActiveItem: (id: number) => itemRef.current?.id === id,
    isCurrentItem: (id: number) =>
      claimedRef.current !== null ? claimedRef.current === id : itemRef.current?.id === id,
    isLeaseHeldFor: (id: number) => heldRef.current === id,
    leaseState,
    lockedByOther,
    retainedReadOnly,
    needsRevalidation,
    leaseInvalid,
  } as unknown as WorkbenchLease;

  const mutations = useAnnotationMutations({
    state,
    runtime,
    session,
    datasetId: 'ds1',
    activeItem: item,
    dataset: DATASET,
    draft: EMPTY_DRAFT,
    clientSessionId: 'sid',
    isSeg: false,
    qc,
    notify: spies.notify,
    historyOpen: false,
    patchClassesInCache: spies.patchClassesInCache,
  });

  handleRef.current = { runtime };
  return { mutations, runtime };
}

function renderReviewHarness(initialProps: HarnessProps) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rendered = renderHook((props: HarnessProps) => Harness(props), {
    initialProps,
    wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  });
  return rendered;
}

beforeEach(() => {
  apiMocks.reviewItem.mockReset();
  apiMocks.releaseItem.mockReset();
  apiMocks.submitAnnotation.mockReset();
  apiMocks.rollbackAnnotation.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('reviewMut item/status/lease scoping', () => {
  it('sends captured item id, expected status, and base version explicitly', async () => {
    const item = makeItem(1, 'in_review', 5);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    apiMocks.reviewItem.mockResolvedValue({
      ok: true,
      item: { ...item, status: 'approved', annotation_version: 6 },
    });
    const rendered = renderReviewHarness({ item, spies, handleRef });

    await act(async () => {
      await rendered.result.current.mutations.reviewMut.mutateAsync({
        itemId: 1,
        decision: 'approved',
      });
    });

    expect(apiMocks.reviewItem).toHaveBeenCalledWith({
      itemId: 1,
      decision: 'approved',
      note: '',
      clientSessionId: 'sid',
      baseVersion: 5,
      expectedStatus: 'in_review',
    });
    expect(spies.markIntentionalRelease).toHaveBeenCalledWith(1);
    expect(spies.clearRetainedSnapshot).toHaveBeenCalledWith(1);
    expect(spies.clearLease).toHaveBeenCalledWith(1);
  });

  it('rejects before sending when the requested item is no longer the active item', async () => {
    const item1 = makeItem(1, 'in_review', 5);
    const item2 = makeItem(2, 'pending', 2);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    const rendered = renderReviewHarness({ item: item1, spies, handleRef });
    const staleReviewMut = rendered.result.current.mutations.reviewMut;

    rendered.rerender({ item: item2, spies, handleRef });

    let err: unknown;
    await act(async () => {
      try {
        await staleReviewMut.mutateAsync({ itemId: 1, decision: 'approved' });
      } catch (e) {
        err = e;
      }
    });

    expect(apiMocks.reviewItem).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(Error);
    expect(getErrorScope(err)?.itemId).toBe(1);
    expect(spies.notify).not.toHaveBeenCalled();
  });

  it('rejects when the live status no longer matches the captured expected status', async () => {
    const inReview = makeItem(1, 'in_review', 5);
    const approved = makeItem(1, 'approved', 5);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    const rendered = renderReviewHarness({ item: inReview, spies, handleRef });
    const staleReviewMut = rendered.result.current.mutations.reviewMut;

    rendered.rerender({ item: approved, spies, handleRef, leaseState: 'released', leaseHeld: false });

    let err: unknown;
    await act(async () => {
      try {
        await staleReviewMut.mutateAsync({
          itemId: 1,
          expectedStatus: 'in_review',
          decision: 'approved',
        });
      } catch (e) {
        err = e;
      }
    });

    expect(apiMocks.reviewItem).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(Error);
    expect(getErrorScope(err)?.itemId).toBe(1);
  });

  it('rejects when the review lease is not held for the item', async () => {
    const item = makeItem(1, 'in_review', 5);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    const rendered = renderReviewHarness({
      item,
      spies,
      handleRef,
      leaseState: 'leased',
      leaseHeld: false,
    });

    let err: unknown;
    await act(async () => {
      try {
        await rendered.result.current.mutations.reviewMut.mutateAsync({
          itemId: 1,
          expectedStatus: 'in_review',
          decision: 'approved',
        });
      } catch (e) {
        err = e;
      }
    });

    expect(apiMocks.reviewItem).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(Error);
    expect(getErrorScope(err)?.itemId).toBe(1);
  });


  it('rejects retained in_review items without calling the review API', async () => {
    const item = makeItem(1, 'in_review', 5);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    const rendered = renderReviewHarness({
      item,
      spies,
      handleRef,
      leaseState: 'leased',
      leaseHeld: true,
      retainedReadOnly: true,
    });

    let err: unknown;
    await act(async () => {
      try {
        await rendered.result.current.mutations.reviewMut.mutateAsync({
          itemId: 1,
          expectedStatus: 'in_review',
          decision: 'approved',
        });
      } catch (e) {
        err = e;
      }
    });

    expect(apiMocks.reviewItem).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(Error);
    expect(getErrorScope(err)?.itemId).toBe(1);
    expect(spies.markIntentionalRelease).not.toHaveBeenCalled();
  });

  it('rejects review while lease revalidation is required', async () => {
    const item = makeItem(1, 'in_review', 5);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    const rendered = renderReviewHarness({
      item,
      spies,
      handleRef,
      leaseState: 'leased',
      leaseHeld: true,
      needsRevalidation: true,
    });

    let err: unknown;
    await act(async () => {
      try {
        await rendered.result.current.mutations.reviewMut.mutateAsync({
          itemId: 1,
          expectedStatus: 'in_review',
          decision: 'approved',
        });
      } catch (e) {
        err = e;
      }
    });

    expect(apiMocks.reviewItem).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(Error);
    expect(getErrorScope(err)?.itemId).toBe(1);
  });

  it('rejects review when the lease is terminally invalid (404)', async () => {
    const item = makeItem(1, 'in_review', 5);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    const rendered = renderReviewHarness({
      item,
      spies,
      handleRef,
      leaseState: 'released',
      leaseHeld: false,
      leaseInvalid: true,
    });

    let err: unknown;
    await act(async () => {
      try {
        await rendered.result.current.mutations.reviewMut.mutateAsync({
          itemId: 1,
          expectedStatus: 'in_review',
          decision: 'approved',
        });
      } catch (e) {
        err = e;
      }
    });

    expect(apiMocks.reviewItem).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(Error);
    expect(getErrorScope(err)?.itemId).toBe(1);
  });

  it('ignores a late review response after switching to another item', async () => {
    const item1 = makeItem(1, 'in_review', 5);
    const item2 = makeItem(2, 'pending', 2);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    let resolveReview!: (value: unknown) => void;
    apiMocks.reviewItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReview = resolve;
        }),
    );
    const rendered = renderReviewHarness({ item: item1, spies, handleRef });
    const runtime = handleRef.current!.runtime;
    runtime.editSeqRef.current = 3;

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = rendered.result.current.mutations.reviewMut.mutateAsync({
        itemId: 1,
        expectedStatus: 'in_review',
        decision: 'approved',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMocks.reviewItem).toHaveBeenCalledTimes(1);

    rendered.rerender({ item: item2, spies, handleRef, leaseState: 'leased', leaseHeld: true });
    expect(runtime.loadedItemRef.current).toEqual({ id: 2, ver: 2 });

    await act(async () => {
      resolveReview({ ok: true, item: { ...item1, status: 'approved', annotation_version: 6 } });
      await pending;
    });

    // Item-scoped cleanup still runs for the reviewed item...
    expect(spies.markIntentionalRelease).toHaveBeenCalledWith(1);
    expect(spies.markIntentionalRelease).not.toHaveBeenCalledWith(2);
    expect(spies.clearRetainedSnapshot).toHaveBeenCalledWith(1);
    // ...but the new item's lease/dirty/seq cursors are untouched.
    expect(spies.clearLease).not.toHaveBeenCalled();
    expect(spies.setIsDirty).not.toHaveBeenCalled();
    expect(runtime.savedSeqRef.current).toBe(0);
    expect(runtime.ackedSeqRef.current).toBe(0);
    expect(runtime.loadedItemRef.current).toEqual({ id: 2, ver: 2 });
  });
});

describe('same-item reactivation (A->B->A) stale responses', () => {
  it('ignores a stale review success after leaving and returning to the same item', async () => {
    const item1 = makeItem(1, 'in_review', 5);
    const item2 = makeItem(2, 'pending', 2);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    let resolveReview!: (value: unknown) => void;
    apiMocks.reviewItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReview = resolve;
        }),
    );
    const rendered = renderReviewHarness({ item: item1, spies, handleRef });
    const runtime = handleRef.current!.runtime;
    const oldEpoch = runtime.activationEpochRef.current;

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = rendered.result.current.mutations.reviewMut.mutateAsync({
        itemId: 1,
        expectedStatus: 'in_review',
        decision: 'approved',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMocks.reviewItem).toHaveBeenCalledTimes(1);

    rendered.rerender({ item: item2, spies, handleRef });
    rendered.rerender({ item: item1, spies, handleRef });
    expect(runtime.activationEpochRef.current).toBeGreaterThan(oldEpoch);
    // Fresh edits on the reactivated item 1.
    runtime.editSeqRef.current = 3;
    runtime.savedSeqRef.current = 1;
    runtime.ackedSeqRef.current = 1;
    runtime.loadedVersionRef.current = 5;
    runtime.loadedItemRef.current = { id: 1, ver: 5 };

    await act(async () => {
      resolveReview({ ok: true, item: { ...item1, status: 'approved', annotation_version: 6 } });
      await pending;
    });

    expect(spies.markIntentionalRelease).not.toHaveBeenCalled();
    expect(spies.clearRetainedSnapshot).not.toHaveBeenCalled();
    expect(spies.clearLease).not.toHaveBeenCalled();
    expect(spies.setIsDirty).not.toHaveBeenCalled();
    expect(spies.patchItem).not.toHaveBeenCalled();
    expect(spies.notify).not.toHaveBeenCalled();
    expect(runtime.editSeqRef.current).toBe(3);
    expect(runtime.savedSeqRef.current).toBe(1);
    expect(runtime.ackedSeqRef.current).toBe(1);
    expect(runtime.loadedVersionRef.current).toBe(5);
    expect(runtime.loadedItemRef.current).toEqual({ id: 1, ver: 5 });
  });

  it('ignores a stale submit success after leaving and returning to the same item', async () => {
    const item1 = makeItem(1, 'pending', 1);
    const item2 = makeItem(2, 'pending', 2);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    let resolveSubmit!: (value: unknown) => void;
    apiMocks.submitAnnotation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const rendered = renderReviewHarness({ item: item1, spies, handleRef });
    const runtime = handleRef.current!.runtime;
    const oldEpoch = runtime.activationEpochRef.current;
    runtime.editSeqRef.current = 1;

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = rendered.result.current.mutations.submitMut.mutateAsync({
        itemId: 1,
        asDraft: false,
        keepLock: false,
        seq: 1,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMocks.submitAnnotation).toHaveBeenCalledTimes(1);

    rendered.rerender({ item: item2, spies, handleRef });
    rendered.rerender({ item: item1, spies, handleRef });
    expect(runtime.activationEpochRef.current).toBeGreaterThan(oldEpoch);
    runtime.editSeqRef.current = 3;
    runtime.savedSeqRef.current = 1;
    runtime.ackedSeqRef.current = 1;
    runtime.loadedVersionRef.current = 1;
    runtime.loadedItemRef.current = { id: 1, ver: 1 };
    const freshDraft = runtime.draftRef.current;

    await act(async () => {
      resolveSubmit({ ok: true, item: { ...item1, annotation_version: 2 }, version: 2 });
      await pending;
    });

    expect(spies.setIsDirty).not.toHaveBeenCalled();
    expect(spies.clearLease).not.toHaveBeenCalled();
    expect(spies.markLeaseHeld).not.toHaveBeenCalled();
    expect(spies.markIntentionalRelease).not.toHaveBeenCalled();
    expect(spies.patchItem).not.toHaveBeenCalled();
    expect(spies.clearRetainedSnapshot).not.toHaveBeenCalled();
    expect(spies.notify).not.toHaveBeenCalled();
    expect(runtime.draftRef.current).toBe(freshDraft);
    expect(runtime.editSeqRef.current).toBe(3);
    expect(runtime.savedSeqRef.current).toBe(1);
    expect(runtime.ackedSeqRef.current).toBe(1);
    expect(runtime.loadedVersionRef.current).toBe(1);
    expect(runtime.loadedItemRef.current).toEqual({ id: 1, ver: 1 });
  });

  it('ignores a stale rollback success after leaving and returning to the same item', async () => {
    const item1 = makeItem(1, 'pending', 1);
    const item2 = makeItem(2, 'pending', 2);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    let resolveRollback!: (value: unknown) => void;
    apiMocks.rollbackAnnotation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRollback = resolve;
        }),
    );
    const rendered = renderReviewHarness({ item: item1, spies, handleRef });
    const runtime = handleRef.current!.runtime;
    const oldEpoch = runtime.activationEpochRef.current;

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = rendered.result.current.mutations.rollbackMut.mutateAsync(1);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMocks.rollbackAnnotation).toHaveBeenCalledTimes(1);

    rendered.rerender({ item: item2, spies, handleRef });
    rendered.rerender({ item: item1, spies, handleRef });
    expect(runtime.activationEpochRef.current).toBeGreaterThan(oldEpoch);
    runtime.editSeqRef.current = 3;
    runtime.savedSeqRef.current = 1;
    runtime.ackedSeqRef.current = 1;
    runtime.loadedVersionRef.current = 1;
    runtime.loadedItemRef.current = { id: 1, ver: 1 };
    const freshDraft = runtime.draftRef.current;

    await act(async () => {
      resolveRollback({
        ok: true,
        item: { ...item1, annotation_version: 2, boxes: [{ cls: 0, cx: 0.4, cy: 0.4, w: 0.2, h: 0.2 }] },
      });
      await pending;
    });

    expect(spies.setHistoryOpen).not.toHaveBeenCalled();
    expect(spies.setDraft).not.toHaveBeenCalled();
    expect(spies.setUndoStack).not.toHaveBeenCalled();
    expect(spies.setRedoStack).not.toHaveBeenCalled();
    expect(spies.setIsDirty).not.toHaveBeenCalled();
    expect(spies.clearLease).not.toHaveBeenCalled();
    expect(spies.markIntentionalRelease).not.toHaveBeenCalled();
    expect(spies.patchItem).not.toHaveBeenCalled();
    expect(spies.clearRetainedSnapshot).not.toHaveBeenCalled();
    expect(spies.notify).not.toHaveBeenCalled();
    expect(runtime.draftRef.current).toBe(freshDraft);
    expect(runtime.editSeqRef.current).toBe(3);
    expect(runtime.savedSeqRef.current).toBe(1);
    expect(runtime.ackedSeqRef.current).toBe(1);
    expect(runtime.loadedVersionRef.current).toBe(1);
    expect(runtime.loadedItemRef.current).toEqual({ id: 1, ver: 1 });
  });

  it('tags stale activation epochs on review and rollback failures without notifying', async () => {
    const item1 = makeItem(1, 'in_review', 5);
    const item2 = makeItem(2, 'pending', 2);
    const spies = makeSpies();
    const handleRef: MutableRefObject<{ runtime: DraftRuntime } | null> = { current: null };
    let rejectReview!: (reason?: unknown) => void;
    apiMocks.reviewItem.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectReview = reject;
        }),
    );
    const rendered = renderReviewHarness({ item: item1, spies, handleRef });
    const runtime = handleRef.current!.runtime;
    const oldEpoch = runtime.activationEpochRef.current;

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = rendered.result.current.mutations.reviewMut.mutateAsync({
        itemId: 1,
        expectedStatus: 'in_review',
        decision: 'approved',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    rendered.rerender({ item: item2, spies, handleRef });
    rendered.rerender({ item: item1, spies, handleRef });

    let err: unknown;
    await act(async () => {
      rejectReview(new Error('review failed'));
      try {
        await pending;
      } catch (e) {
        err = e;
      }
    });
    expect(getErrorScope(err)?.itemId).toBe(1);
    expect(getErrorScope(err)?.epoch).toBe(oldEpoch);
    expect(spies.notify).not.toHaveBeenCalled();

    let rejectRollback!: (reason?: unknown) => void;
    apiMocks.rollbackAnnotation.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRollback = reject;
        }),
    );
    const rolledEpoch = runtime.activationEpochRef.current;
    let rollbackPending!: Promise<unknown>;
    await act(async () => {
      rollbackPending = rendered.result.current.mutations.rollbackMut.mutateAsync(1);
      await Promise.resolve();
      await Promise.resolve();
    });
    rendered.rerender({ item: item2, spies, handleRef });
    rendered.rerender({ item: item1, spies, handleRef });
    await act(async () => {
      rejectRollback(new Error('rollback failed'));
      try {
        await rollbackPending;
      } catch {
        // expected rejection
      }
    });
    expect(runtime.activationEpochRef.current).toBeGreaterThan(rolledEpoch);
    expect(spies.notify).not.toHaveBeenCalled();
  });
});
