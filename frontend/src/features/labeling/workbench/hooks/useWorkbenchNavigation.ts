import { useCallback, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, api } from '../../../../api/client';
import type { DatasetItem } from '../../../../api/types';
import { PAGE_SIZE } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';
import type { AnnotationMutations } from './useAnnotationMutations';

type ClaimResult = Awaited<ReturnType<typeof api.claimItem>>;
type ClaimAttempt = { ok: true; res: ClaimResult } | { ok: false; err: unknown };
type NextClaimResult = { ok: boolean; empty: boolean; item: DatasetItem | null };
type NextClaimAttempt = { ok: true; res: NextClaimResult } | { ok: false; err: unknown };
type ClaimOutcome = 'ok' | 'conflict' | 'error' | 'stale';

interface SharedWaiter<T> {
  promise: Promise<T>;
  done: () => number;
}

interface SharedFlight<T> {
  promise: Promise<T>;
  waiters: number;
}

/**
 * Share one in-flight request per key between concurrent callers. `done()` reports how many
 * waiters on that specific flight still hold the result; 0 means the last waiter finished
 * and a lease nobody adopted should be released. Each flight keeps its own waiter count, so
 * a late waiter from an older flight cannot cancel the count of a newer flight.
 */
function acquireShared<K, T>(
  flights: Map<K, SharedFlight<T>>,
  key: K,
  start: () => Promise<T>,
): SharedWaiter<T> {
  let flight = flights.get(key);
  if (!flight) {
    const holder: { current: SharedFlight<T> | null } = { current: null };
    const promise = (async (): Promise<T> => {
      try {
        return await start();
      } finally {
        if (flights.get(key) === holder.current) flights.delete(key);
      }
    })();
    const created: SharedFlight<T> = { promise, waiters: 0 };
    holder.current = created;
    flights.set(key, created);
    flight = created;
  }
  flight.waiters += 1;
  const bound = flight;
  return {
    promise: bound.promise,
    done: () => {
      bound.waiters = Math.max(0, bound.waiters - 1);
      return bound.waiters;
    },
  };
}

/** Save / image navigation / submit-review handlers, symmetric across YOLO and Seg. */
export function useWorkbenchNavigation({
  state,
  refs,
  activeItem,
  items,
  currentIdx,
  totalMatched,
  datasetId,
  clientSessionId,
  isDirty,
  autoSave,
  lockedByOther,
  canvasReady,
  submitMut,
  reviewMut,
  handleSubmitError,
  notify,
  qc,
  clearRetainedSnapshot,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  activeItem: DatasetItem | undefined;
  items: DatasetItem[];
  currentIdx: number;
  totalMatched: number;
  datasetId: string;
  clientSessionId: string;
  isDirty: boolean;
  autoSave: boolean;
  lockedByOther: boolean;
  canvasReady: boolean;
  submitMut: AnnotationMutations['submitMut'];
  reviewMut: AnnotationMutations['reviewMut'];
  handleSubmitError: (err: unknown, intent: 'draft' | 'review' | 'approve') => boolean;
  notify: (msg: string) => void;
  qc: QueryClient;
  clearRetainedSnapshot: (itemId?: number) => void;
}) {
  const {
    statusFilter,
    setStatusFilter,
    pageOffset,
    setPageOffset,
    selectedId,
    setSelectedId,
    pendingSwitchId,
    setPendingSwitchId,
    setPendingLocateId,
    setLockState,
    setIsDirty,
  } = state;
  const {
    mountedRef,
    hasLeaseRef,
    claimedItemIdRef,
    editSeqRef,
    intentionallyReleasedRef,
  } = refs;
  const navSeqRef = useRef(0);
  const claimFlightsRef = useRef<Map<number, SharedFlight<ClaimAttempt>>>(new Map());
  const nextClaimFlightsRef = useRef<Map<string, SharedFlight<NextClaimAttempt>>>(new Map());

  const acquireClaim = useCallback(
    (targetId: number): SharedWaiter<ClaimAttempt> =>
      acquireShared(
        claimFlightsRef.current,
        targetId,
        async (): Promise<ClaimAttempt> => {
          try {
            return { ok: true, res: await api.claimItem(targetId, clientSessionId) };
          } catch (err) {
            return { ok: false, err };
          }
        },
      ),
    [clientSessionId],
  );

  const acquireNextClaim = useCallback(
    (excludeItemId?: number): SharedWaiter<NextClaimAttempt> =>
      acquireShared(
        nextClaimFlightsRef.current,
        `${datasetId}:${excludeItemId ?? ''}`,
        async (): Promise<NextClaimAttempt> => {
          try {
            return {
              ok: true,
              res: await api.claimNextItem(datasetId, clientSessionId, excludeItemId),
            };
          } catch (err) {
            return { ok: false, err };
          }
        },
      ),
    [clientSessionId, datasetId],
  );

  // Save & Image Navigation (LabelImg Auto Save + Unsaved Prompt + Lease Release)
  const saveDraftNow = useCallback(
    async (keepLock = true, preserveRetained = false): Promise<boolean> => {
      // Saving a draft does not depend on the canvas being ready; blocking here would trap a
      // dirty draft whenever the image is still loading or failed.
      if (!activeItem || lockedByOther || submitMut.isPending) return false;
      try {
        await submitMut.mutateAsync({
          itemId: activeItem.id,
          asDraft: true,
          autoApprove: false,
          keepLock,
          preserveRetained,
          seq: editSeqRef.current,
        });
        notify('已保存');
        return true;
      } catch (err) {
        if (!handleSubmitError(err, 'draft')) notify('保存失败');
        return false;
      }
    },
    [activeItem, editSeqRef, handleSubmitError, lockedByOther, notify, submitMut],
  );

  const releaseCurrentIfClean = useCallback(
    async (itemId: number) => {
      if (hasLeaseRef.current && claimedItemIdRef.current === itemId) {
        hasLeaseRef.current = false;
        claimedItemIdRef.current = null;
        await api.releaseItem(itemId, clientSessionId).catch(() => {});
      }
    },
    [claimedItemIdRef, clientSessionId, hasLeaseRef],
  );

  const releaseLeaseForSwitch = useCallback(
    (keepId: number | null, previousId: number | null) => {
      if (previousId !== null && previousId !== keepId) {
        intentionallyReleasedRef.current.add(previousId);
      }
      const heldId = hasLeaseRef.current ? claimedItemIdRef.current : null;
      if (heldId !== null && heldId !== keepId) {
        intentionallyReleasedRef.current.add(heldId);
        void releaseCurrentIfClean(heldId);
      }
    },
    [claimedItemIdRef, hasLeaseRef, intentionallyReleasedRef, releaseCurrentIfClean],
  );

  const adoptClaimedLease = useCallback(
    (itemId: number, item?: DatasetItem) => {
      intentionallyReleasedRef.current.delete(itemId);
      hasLeaseRef.current = true;
      claimedItemIdRef.current = itemId;
      setLockState(null);
      if (item) refs.patchItemInCacheRef.current(item);
    },
    [claimedItemIdRef, hasLeaseRef, intentionallyReleasedRef, refs, setLockState],
  );

  /** Claim a target first; only then release the previous clean lease and activate it. */
  const claimAndActivate = useCallback(
    async (
      targetId: number,
      seq: number,
      nextOffset?: number,
      nextStatusFilter?: string,
    ): Promise<ClaimOutcome> => {
      if (!mountedRef.current || seq !== navSeqRef.current) return 'stale';
      const waiter = acquireClaim(targetId);
      const attempt = await waiter.promise;
      const remaining = waiter.done();
      if (!attempt.ok) {
        if (!mountedRef.current || seq !== navSeqRef.current) return 'stale';
        if (hasLeaseRef.current && claimedItemIdRef.current === targetId) {
          hasLeaseRef.current = false;
          claimedItemIdRef.current = null;
        }
        if (attempt.err instanceof ApiError && attempt.err.status === 409 && attempt.err.data?.error === 'item_locked') {
          qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
          notify('图片已被其他人领取，请选择其他图片');
          return 'conflict';
        }
        notify(attempt.err instanceof Error && attempt.err.message ? attempt.err.message : '切换图片失败');
        return 'error';
      }
      if (!mountedRef.current || seq !== navSeqRef.current) {
        if (
          remaining === 0 &&
          !(hasLeaseRef.current && claimedItemIdRef.current === targetId)
        ) {
          void api.releaseItem(targetId, clientSessionId).catch(() => {});
        }
        return 'stale';
      }

      releaseLeaseForSwitch(targetId, activeItem?.id ?? null);
      adoptClaimedLease(targetId, attempt.res.item);
      if (typeof nextStatusFilter === 'string') setStatusFilter(nextStatusFilter);
      if (typeof nextOffset === 'number') setPageOffset(nextOffset);
      if (typeof nextOffset === 'number' || typeof nextStatusFilter === 'string') {
        setPendingLocateId(targetId);
      } else {
        setPendingLocateId(null);
      }
      setSelectedId(targetId);
      return 'ok';
    },
    [
      acquireClaim,
      activeItem?.id,
      adoptClaimedLease,
      claimedItemIdRef,
      clientSessionId,
      datasetId,
      hasLeaseRef,
      mountedRef,
      notify,
      qc,
      releaseLeaseForSwitch,
      setPageOffset,
      setPendingLocateId,
      setSelectedId,
      setStatusFilter,
    ],
  );

  const switchToItem = useCallback(
    async (targetId: number) => {
      if (targetId === selectedId) return;
      const seq = ++navSeqRef.current;
      if (isDirty && activeItem && !lockedByOther) {
        if (autoSave) {
          const ok = await saveDraftNow(true, true);
          if (!ok || seq !== navSeqRef.current) return;
        } else {
          setPendingSwitchId(targetId);
          return;
        }
      }
      await claimAndActivate(targetId, seq);
    },
    [
      activeItem,
      autoSave,
      claimAndActivate,
      isDirty,
      lockedByOther,
      saveDraftNow,
      selectedId,
      setPendingSwitchId,
    ],
  );

  const discardPendingSwitch = useCallback(() => {
    if (pendingSwitchId === null) return;
    setPendingSwitchId(null);
    const seq = ++navSeqRef.current;
    void claimAndActivate(pendingSwitchId, seq).then((outcome) => {
      if (outcome === 'ok') setIsDirty(false);
    });
  }, [claimAndActivate, pendingSwitchId, setIsDirty, setPendingSwitchId]);

  const saveAndSwitch = useCallback(async () => {
    if (pendingSwitchId === null) return;
    const targetId = pendingSwitchId;
    setPendingSwitchId(null);
    const seq = ++navSeqRef.current;
    const ok = await saveDraftNow(true, true);
    if (!ok || seq !== navSeqRef.current) return;
    await claimAndActivate(targetId, seq);
  }, [claimAndActivate, pendingSwitchId, saveDraftNow, setPendingSwitchId]);

  const fetchDestinationId = useCallback(
    async (
      nextOffset: number,
      select: 'first' | 'last',
      filterOverride = statusFilter,
    ): Promise<number | null> => {
      const res = await api.datasetItems(
        datasetId,
        '',
        filterOverride,
        '',
        nextOffset,
        PAGE_SIZE,
        undefined,
        true,
        clientSessionId,
      );
      if (res.items.length === 0) return null;
      return select === 'last' ? res.items[res.items.length - 1].id : res.items[0].id;
    },
    [clientSessionId, datasetId, statusFilter],
  );

  const findNextAvailableAfter = useCallback(
    async (
      afterId: number,
      filter: string,
    ): Promise<{ itemId: number; offset: number } | null> => {
      const first = await api.datasetItems(
        datasetId,
        '',
        filter,
        '',
        0,
        1,
        undefined,
        true,
        clientSessionId,
      );
      const total = first.total_matched;
      if (total <= 0 || first.items.length === 0) return null;
      if (first.items[0].id > afterId) {
        return { itemId: first.items[0].id, offset: 0 };
      }
      let lo = 1;
      let hi = total - 1;
      let foundIndex = -1;
      let foundId = -1;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const res = await api.datasetItems(
          datasetId,
          '',
          filter,
          '',
          mid,
          1,
          undefined,
          true,
          clientSessionId,
        );
        if (res.items.length === 0) {
          // The queue shrank concurrently; earlier items may still be available.
          hi = mid - 1;
          continue;
        }
        const probe = res.items[0];
        if (probe.id > afterId) {
          foundIndex = mid;
          foundId = probe.id;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      if (foundIndex < 0) {
        // No greater id: wrap to the start of the queue. Returning null here would clear the
        // selection even though smaller-id items are still waiting in the queue.
        const wrap = first.items[0];
        if (wrap.id === afterId) return null;
        return { itemId: wrap.id, offset: 0 };
      }
      return { itemId: foundId, offset: Math.floor(foundIndex / PAGE_SIZE) * PAGE_SIZE };
    },
    [clientSessionId, datasetId],
  );

  /**
   * Advance to the next available item in a queue after `afterId` left it. Wraps around the
   * queue; clearing the selection only happens when the queue is genuinely empty. When
   * `switchFilter` is provided the destination list adopts that status filter.
   */
  const advanceToNextAvailable = useCallback(
    async (
      afterId: number,
      filter: string,
      switchFilter?: string,
      errorMessage = '加载图片列表失败',
    ): Promise<void> => {
      const seq = ++navSeqRef.current;
      let emptyQueue = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let nextTarget: { itemId: number; offset: number } | null;
        try {
          nextTarget = await findNextAvailableAfter(afterId, filter);
        } catch (err) {
          if (!mountedRef.current || seq !== navSeqRef.current) return;
          notify(err instanceof Error && err.message ? err.message : errorMessage);
          return;
        }
        if (!mountedRef.current || seq !== navSeqRef.current) return;
        if (!nextTarget) {
          emptyQueue = true;
          break;
        }
        const outcome = await claimAndActivate(
          nextTarget.itemId,
          seq,
          nextTarget.offset,
          switchFilter,
        );
        if (outcome === 'ok' || outcome === 'stale') return;
        if (outcome !== 'conflict') return;
      }
      if (!mountedRef.current || seq !== navSeqRef.current) return;
      if (emptyQueue) {
        // The queue really is empty: clear the stale selection/snapshot. Keep the current
        // filter here; switchFilter is only applied when a destination item is claimed.
        clearRetainedSnapshot(afterId);
        setSelectedId((prev) => (prev === afterId ? null : prev));
        setPendingLocateId((prev) => (prev === afterId ? null : prev));
        qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
        return;
      }
      // Conflicts exhausted while the queue is still non-empty: keep the current item on
      // screen instead of blanking the workbench, and let the user retry.
      notify('连续多张图片已被他人领取，请重试');
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
    },
    [
      claimAndActivate,
      clearRetainedSnapshot,
      datasetId,
      findNextAvailableAfter,
      mountedRef,
      notify,
      qc,
      setPendingLocateId,
      setSelectedId,
    ],
  );

  const handleStatusFilterChange = useCallback(
    async (nextFilter: string) => {
      if (nextFilter === statusFilter) return;
      const seq = ++navSeqRef.current;
      if (isDirty && activeItem && !lockedByOther) {
        if (!autoSave) {
          notify('当前有未保存修改，请先保存或放弃后再切换筛选');
          return;
        }
        const ok = await saveDraftNow(true, true);
        if (!ok || seq !== navSeqRef.current) return;
      }
      let targetId: number | null;
      try {
        targetId = await fetchDestinationId(0, 'first', nextFilter);
      } catch (err) {
        if (!mountedRef.current || seq !== navSeqRef.current) return;
        notify(err instanceof Error && err.message ? err.message : '加载图片列表失败');
        return;
      }
      if (!mountedRef.current || seq !== navSeqRef.current) return;
      if (targetId !== null) {
        await claimAndActivate(targetId, seq, 0, nextFilter);
        return;
      }
      releaseLeaseForSwitch(null, activeItem?.id ?? null);
      clearRetainedSnapshot();
      setPendingLocateId(null);
      setSelectedId(null);
      setPageOffset(0);
      setStatusFilter(nextFilter);
    },
    [
      activeItem,
      autoSave,
      claimAndActivate,
      clearRetainedSnapshot,
      fetchDestinationId,
      isDirty,
      lockedByOther,
      mountedRef,
      notify,
      releaseLeaseForSwitch,
      saveDraftNow,
      setPageOffset,
      setPendingLocateId,
      setSelectedId,
      setStatusFilter,
      statusFilter,
    ],
  );

  /** Move between pages by claiming the destination boundary item before changing pages. */
  const changePage = useCallback(
    async (nextOffset: number, select: 'first' | 'last') => {
      if (nextOffset === pageOffset || nextOffset < 0) return;
      const seq = ++navSeqRef.current;
      if (isDirty && activeItem && !lockedByOther) {
        if (!autoSave) {
          notify('当前有未保存修改，请先保存或放弃后再翻页');
          return;
        }
        const ok = await saveDraftNow(true, true);
        if (!ok || seq !== navSeqRef.current) return;
      }
      let targetId: number | null;
      try {
        targetId = await fetchDestinationId(nextOffset, select);
      } catch (err) {
        if (!mountedRef.current || seq !== navSeqRef.current) return;
        notify(err instanceof Error && err.message ? err.message : '加载图片列表失败');
        return;
      }
      if (!mountedRef.current || seq !== navSeqRef.current) return;
      if (targetId === null) {
        notify('目标页暂无可切换的图片');
        qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
        return;
      }
      await claimAndActivate(targetId, seq, nextOffset);
    },
    [
      activeItem,
      autoSave,
      claimAndActivate,
      datasetId,
      fetchDestinationId,
      isDirty,
      lockedByOther,
      mountedRef,
      notify,
      pageOffset,
      qc,
      saveDraftNow,
    ],
  );

  const claimNextAndSelect = useCallback(async () => {
    if (!datasetId) return;
    const seq = ++navSeqRef.current;
    if (isDirty && activeItem && !lockedByOther) {
      if (autoSave) {
        const ok = await saveDraftNow(true, true);
        if (!ok || seq !== navSeqRef.current) return;
      } else {
        notify('当前有未保存修改，请先保存或放弃后再领取下一张');
        return;
      }
    }
    const waiter = acquireNextClaim(activeItem?.id);
    const attempt = await waiter.promise;
    const remaining = waiter.done();
    if (!attempt.ok) {
      if (!mountedRef.current || seq !== navSeqRef.current) return;
      notify(
        attempt.err instanceof Error && attempt.err.message
          ? `领取空闲样本失败：${attempt.err.message}`
          : '领取空闲样本失败',
      );
      return;
    }
    const res = attempt.res;
    const claimedId = res.item?.id ?? null;
    if (!mountedRef.current || seq !== navSeqRef.current) {
      if (
        claimedId !== null &&
        remaining === 0 &&
        !(hasLeaseRef.current && claimedItemIdRef.current === claimedId)
      ) {
        void api.releaseItem(claimedId, clientSessionId).catch(() => {});
      }
      return;
    }
    if (res.empty || !res.item || claimedId === null) {
      notify('暂无空闲待标图片');
      return;
    }
    releaseLeaseForSwitch(claimedId, activeItem?.id ?? null);
    adoptClaimedLease(claimedId, res.item);
    notify(`已锁定空闲样本：${res.item.name}`);
    setPendingLocateId(claimedId);
    setSelectedId(res.item.id);
    await qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
  }, [
    acquireNextClaim,
    activeItem?.id,
    adoptClaimedLease,
    autoSave,
    claimedItemIdRef,
    clientSessionId,
    datasetId,
    hasLeaseRef,
    isDirty,
    lockedByOther,
    mountedRef,
    notify,
    qc,
    releaseLeaseForSwitch,
    saveDraftNow,
    setPendingLocateId,
    setSelectedId,
  ]);

  const hasPrevPage = pageOffset > 0;
  const hasNextPage = pageOffset + items.length < totalMatched;

  const goPrev = useCallback(() => {
    if (currentIdx > 0) {
      void switchToItem(items[currentIdx - 1].id);
      return;
    }
    if (hasPrevPage) void changePage(Math.max(0, pageOffset - PAGE_SIZE), 'last');
  }, [changePage, currentIdx, hasPrevPage, items, pageOffset, switchToItem]);

  const goNext = useCallback(() => {
    if (currentIdx >= 0 && currentIdx < items.length - 1) {
      void switchToItem(items[currentIdx + 1].id);
      return;
    }
    if (currentIdx < 0 && items.length > 0) {
      void switchToItem(items[0].id);
      return;
    }
    if (hasNextPage) void changePage(pageOffset + PAGE_SIZE, 'first');
  }, [changePage, currentIdx, hasNextPage, items, pageOffset, switchToItem]);

  const verifyAndNext = useCallback(async () => {
    if (!activeItem || lockedByOther || !canvasReady || submitMut.isPending || reviewMut.isPending) return;
    const seq = ++navSeqRef.current;
    const wasInReview = activeItem.status === 'in_review';
    const reviewing = wasInReview && !isDirty;
    try {
      if (reviewing) {
        await reviewMut.mutateAsync({
          itemId: activeItem.id,
          decision: 'approved',
          preserveRetained: true,
        });
      } else {
        await submitMut.mutateAsync({
          itemId: activeItem.id,
          asDraft: false,
          autoApprove: true,
          keepLock: false,
          preserveRetained: true,
          seq: editSeqRef.current,
        });
      }
    } catch (err) {
      if (seq === navSeqRef.current && !handleSubmitError(err, 'approve')) notify('提交失败');
      return;
    }
    if (!mountedRef.current || seq !== navSeqRef.current) return;
    notify('已通过审核');

    if (!wasInReview) {
      const clearRetainedActive = () => {
        clearRetainedSnapshot(activeItem.id);
        setSelectedId((prev) => (prev === activeItem.id ? null : prev));
        setPendingLocateId((prev) => (prev === activeItem.id ? null : prev));
      };
      const waiter = acquireNextClaim(activeItem.id);
      let attempt: NextClaimAttempt;
      let remaining: number;
      try {
        attempt = await waiter.promise;
      } catch (err) {
        waiter.done();
        clearRetainedActive();
        if (!mountedRef.current || seq !== navSeqRef.current) return;
        notify(
          err instanceof Error && err.message
            ? `领取下一张失败：${err.message}`
            : '领取下一张失败',
        );
        return;
      }
      remaining = waiter.done();
      if (!attempt.ok) {
        clearRetainedActive();
        if (!mountedRef.current || seq !== navSeqRef.current) return;
        notify(
          attempt.err instanceof Error && attempt.err.message
            ? `领取下一张失败：${attempt.err.message}`
            : '领取下一张失败',
        );
        return;
      }
      const nextRes = attempt.res;
      const nextId = nextRes.item?.id ?? null;
      if (!mountedRef.current || seq !== navSeqRef.current) {
        if (
          nextId !== null &&
          remaining === 0 &&
          !(hasLeaseRef.current && claimedItemIdRef.current === nextId)
        ) {
          void api.releaseItem(nextId, clientSessionId).catch(() => {});
        }
        clearRetainedActive();
        return;
      }
      if (nextRes.empty || !nextRes.item || nextId === null) {
        clearRetainedActive();
        notify('暂无空闲待标图片');
        return;
      }
      releaseLeaseForSwitch(nextId, activeItem.id);
      adoptClaimedLease(nextId, nextRes.item);
      setPendingLocateId(nextId);
      setSelectedId(nextId);
      await qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      return;
    }

    // Approving an in_review item always advances inside the in_review queue, regardless of
    // which status filter the (possibly retained) active item was opened under.
    await advanceToNextAvailable(
      activeItem.id,
      'in_review',
      statusFilter === 'in_review' ? undefined : 'in_review',
      '加载审核列表失败',
    );
  }, [
    activeItem,
    acquireNextClaim,
    adoptClaimedLease,
    advanceToNextAvailable,
    canvasReady,
    clearRetainedSnapshot,
    clientSessionId,
    claimedItemIdRef,
    datasetId,
    editSeqRef,
    handleSubmitError,
    hasLeaseRef,
    isDirty,
    lockedByOther,
    mountedRef,
    notify,
    qc,
    releaseLeaseForSwitch,
    reviewMut,
    setPendingLocateId,
    setSelectedId,
    statusFilter,
    submitMut,
  ]);

  return {
    saveDraftNow,
    releaseCurrentIfClean,
    switchToItem,
    discardPendingSwitch,
    saveAndSwitch,
    handleStatusFilterChange,
    changePage,
    claimNextAndSelect,
    goPrev,
    goNext,
    verifyAndNext,
    advanceToNextAvailable,
    hasPrevPage,
    hasNextPage,
  };
}

export type WorkbenchNavigation = ReturnType<typeof useWorkbenchNavigation>;
