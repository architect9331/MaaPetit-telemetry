import { useCallback, useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../../../api/client';
import type { ClaimNextItemResponse } from '../../../../api/client';
import type { DatasetItem } from '../../../../api/types';
import { isItemLocked } from '../../../../api/errors';
import { PAGE_SIZE } from '../dataset';
import type { DraftAccess } from '../draft';
import type { WorkbenchState } from '../session';
import type { WorkbenchLease } from '../session';
import { claimNextAvailable, locateItemPage } from './backendAdapter';
import type { AnnotationMutations } from '../draft';

type ClaimResult = Awaited<ReturnType<typeof api.claimItem>>;
type ClaimAttempt = { ok: true; res: ClaimResult } | { ok: false; err: unknown };
type NextClaimResult = ClaimNextItemResponse;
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
  session,
  draftAccess,
  activeItem,
  items,
  currentIdx,
  totalMatched,
  hasItemsPage,
  datasetId,
  clientSessionId,
  isDirty,
  autoSave,
  lockedByOther,
  canvasReady,
  submitMut,
  reviewMut,
  handleSubmitError,
  saveDraftNow,
  notify,
  qc,
}: {
  state: WorkbenchState;
  session: WorkbenchLease;
  draftAccess: DraftAccess;
  activeItem: DatasetItem | undefined;
  items: DatasetItem[];
  currentIdx: number;
  totalMatched: number;
  hasItemsPage: boolean;
  datasetId: string;
  clientSessionId: string;
  isDirty: boolean;
  autoSave: boolean;
  lockedByOther: boolean;
  canvasReady: boolean;
  submitMut: AnnotationMutations['submitMut'];
  reviewMut: AnnotationMutations['reviewMut'];
  handleSubmitError: (err: unknown, intent: 'draft' | 'review' | 'approve') => boolean;
  saveDraftNow: (keepLock?: boolean, preserveRetained?: boolean) => Promise<boolean>;
  notify: (msg: string) => void;
  qc: QueryClient;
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
    pendingLocateId,
    setPendingLocateId,
    setIsDirty,
  } = state;
  const {
    adoptLease,
    releaseLeaseForSwitch,
    clearRetainedSnapshot,
    clearLease,
    isLeaseHeldFor,
    isMounted,
  } = session;
  const navSeqRef = useRef(0);
  const claimFlightsRef = useRef<Map<number, SharedFlight<ClaimAttempt>>>(new Map());
  const nextClaimFlightsRef = useRef<Map<string, SharedFlight<NextClaimAttempt>>>(new Map());
  // Kept in a ref so the page-locate effect does not restart on every 6s poll.
  const pageIdsRef = useRef<Set<number>>(new Set());
  pageIdsRef.current = new Set(items.map((i) => i.id));

  /**
   * Target item that must be shown but is not on the current page (a `?item=<id>` deep link past
   * page 1, or an item handed over by "claim next"). The backend `locate_item_id` contract returns
   * the target page offset in one request and the adapter relies on that metadata directly.
   *
   * While a locate is in flight, the auto-selection in the session layer holds off — otherwise it
   * would bookmark the first row of whatever page happened to be loaded.
   */
  useEffect(() => {
    if (pendingLocateId === null || !hasItemsPage) return;
    if (pageIdsRef.current.has(pendingLocateId)) {
      setSelectedId(pendingLocateId);
      setPendingLocateId(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      let located: { found: boolean; offset: number | null };
      try {
        located = await locateItemPage({
          datasetId,
          status: statusFilter,
          clientSessionId,
          targetId: pendingLocateId,
        });
      } catch {
        located = { found: false, offset: null };
      }
      if (cancelled) return;
      if (!located.found) {
        // Not in the *filtered* list at all. `claim-next` hands over a rejected / ai_draft / pending
        // / annotating sample, so a view filtered to e.g. `approved` or `in_review` can never show
        // it: dropping the target here would leave the server lease held by an invisible item and
        // the page stuck on someone else's row. Clear the filter and let the locate run again.
        if (statusFilter) {
          setStatusFilter('');
          return;
        }
        setPendingLocateId(null);
        // A stale deep link / claim target must not stay selected — clearing it lets the initial
        // selection effect fall back to the first available item on the page.
        setSelectedId((prev) => (prev === pendingLocateId ? null : prev));
        notify('已锁定的样本不在当前列表中，请刷新后重试');
        return;
      }
      const targetOffset = located.offset;
      if (targetOffset !== null && targetOffset !== pageOffset) {
        setPageOffset(targetOffset);
        return;
      }
      // The live position is on this page even if the cached page is stale. Select the claimed
      // target now; the active query will supply its payload when the refetch completes.
      setSelectedId(pendingLocateId);
      setPendingLocateId(null);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    clientSessionId,
    datasetId,
    hasItemsPage,
    items.length,
    notify,
    pageOffset,
    pendingLocateId,
    setPageOffset,
    setPendingLocateId,
    setSelectedId,
    setStatusFilter,
    statusFilter,
  ]);

  const acquireClaim = useCallback(
    (targetId: number): SharedWaiter<ClaimAttempt> =>
      acquireShared(
        claimFlightsRef.current,
        targetId,
        async (): Promise<ClaimAttempt> => {
          try {
            return { ok: true, res: await api.claimItem({ itemId: targetId, clientSessionId }) };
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
              res: await claimNextAvailable({ datasetId, clientSessionId, excludeItemId }),
            };
          } catch (err) {
            return { ok: false, err };
          }
        },
      ),
    [clientSessionId, datasetId],
  );

  /** Claim a target first; only then release the previous clean lease and activate it. */
  const claimAndActivate = useCallback(
    async (
      targetId: number,
      seq: number,
      nextOffset?: number,
      nextStatusFilter?: string,
    ): Promise<ClaimOutcome> => {
      if (!isMounted() || seq !== navSeqRef.current) return 'stale';
      const waiter = acquireClaim(targetId);
      const attempt = await waiter.promise;
      const remaining = waiter.done();
      if (!attempt.ok) {
        if (!isMounted() || seq !== navSeqRef.current) return 'stale';
        if (isLeaseHeldFor(targetId)) clearLease(targetId);
        if (isItemLocked(attempt.err)) {
          qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
          notify('图片已被其他人领取，请选择其他图片');
          return 'conflict';
        }
        notify(attempt.err instanceof Error && attempt.err.message ? attempt.err.message : '切换图片失败');
        return 'error';
      }
      if (!isMounted() || seq !== navSeqRef.current) {
        if (remaining === 0 && !isLeaseHeldFor(targetId)) {
          void api.releaseItem({ itemId: targetId, clientSessionId }).catch(() => {});
        }
        return 'stale';
      }

      releaseLeaseForSwitch(targetId, activeItem?.id ?? null);
      adoptLease(targetId, attempt.res.item);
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
      adoptLease,
      clearLease,
      clientSessionId,
      datasetId,
      isLeaseHeldFor,
      isMounted,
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
      const res = await api.datasetItems({
        datasetId,
        status: filterOverride,
        offset: nextOffset,
        limit: PAGE_SIZE,
        availableOnly: true,
        clientSessionId,
      });
      if (res.items.length === 0) return null;
      return select === 'last' ? res.items[res.items.length - 1].id : res.items[0].id;
    },
    [clientSessionId, datasetId, statusFilter],
  );

  /**
   * Advance to the next available item after `afterId` left a queue. The backend atomically picks
   * and locks the next item with `claim-next(status, after_id)` (wrapping around); clearing the
   * selection only happens when the queue is genuinely empty. When `switchFilter` is provided the
   * destination list adopts that status filter.
   */
  const advanceToNextAvailable = useCallback(
    async (
      afterId: number,
      filter: string,
      switchFilter?: string,
      errorMessage = '加载图片列表失败',
    ): Promise<void> => {
      const seq = ++navSeqRef.current;
      let res: ClaimNextItemResponse;
      try {
        res = await claimNextAvailable({
          datasetId,
          clientSessionId,
          excludeItemId: afterId,
          status: filter,
          afterId,
        });
      } catch (err) {
        if (!isMounted() || seq !== navSeqRef.current) return;
        notify(err instanceof Error && err.message ? err.message : errorMessage);
        return;
      }
      if (!isMounted() || seq !== navSeqRef.current) {
        if (res.item && !isLeaseHeldFor(res.item.id)) {
          void api.releaseItem({ itemId: res.item.id, clientSessionId }).catch(() => {});
        }
        return;
      }
      if (res.empty || !res.item) {
        // The queue really is empty: clear the stale selection/snapshot. Keep the current
        // filter here; switchFilter is only applied when a destination item is claimed.
        clearRetainedSnapshot(afterId);
        setSelectedId((prev) => (prev === afterId ? null : prev));
        setPendingLocateId((prev) => (prev === afterId ? null : prev));
        qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
        return;
      }
      const claimed = res.item;
      releaseLeaseForSwitch(claimed.id, activeItem?.id ?? null);
      adoptLease(claimed.id, claimed);
      if (typeof switchFilter === 'string') setStatusFilter(switchFilter);
      setPendingLocateId(claimed.id);
      setSelectedId(claimed.id);
    },
    [
      activeItem?.id,
      adoptLease,
      clearRetainedSnapshot,
      clientSessionId,
      datasetId,
      isLeaseHeldFor,
      isMounted,
      notify,
      qc,
      releaseLeaseForSwitch,
      setPendingLocateId,
      setSelectedId,
      setStatusFilter,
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
        if (!isMounted() || seq !== navSeqRef.current) return;
        notify(err instanceof Error && err.message ? err.message : '加载图片列表失败');
        return;
      }
      if (!isMounted() || seq !== navSeqRef.current) return;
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
      isMounted,
      lockedByOther,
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
        if (!isMounted() || seq !== navSeqRef.current) return;
        notify(err instanceof Error && err.message ? err.message : '加载图片列表失败');
        return;
      }
      if (!isMounted() || seq !== navSeqRef.current) return;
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
      isMounted,
      lockedByOther,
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
      if (!isMounted() || seq !== navSeqRef.current) return;
      notify(
        attempt.err instanceof Error && attempt.err.message
          ? `领取空闲样本失败：${attempt.err.message}`
          : '领取空闲样本失败',
      );
      return;
    }
    const res = attempt.res;
    const claimedId = res.item?.id ?? null;
    if (!isMounted() || seq !== navSeqRef.current) {
      if (claimedId !== null && remaining === 0 && !isLeaseHeldFor(claimedId)) {
        void api.releaseItem({ itemId: claimedId, clientSessionId }).catch(() => {});
      }
      return;
    }
    if (res.empty || !res.item || claimedId === null) {
      notify('暂无空闲待标图片');
      return;
    }
    releaseLeaseForSwitch(claimedId, activeItem?.id ?? null);
    adoptLease(claimedId, res.item);
    notify(`已锁定空闲样本：${res.item.name}`);
    setPendingLocateId(claimedId);
    setSelectedId(res.item.id);
    await qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
  }, [
    acquireNextClaim,
    activeItem?.id,
    adoptLease,
    autoSave,
    clientSessionId,
    datasetId,
    isDirty,
    isLeaseHeldFor,
    isMounted,
    lockedByOther,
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
          seq: draftAccess.getEditSeq(),
        });
      }
    } catch (err) {
      if (seq === navSeqRef.current && !handleSubmitError(err, 'approve')) notify('提交失败');
      return;
    }
    if (!isMounted() || seq !== navSeqRef.current) return;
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
        if (!isMounted() || seq !== navSeqRef.current) return;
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
        if (!isMounted() || seq !== navSeqRef.current) return;
        notify(
          attempt.err instanceof Error && attempt.err.message
            ? `领取下一张失败：${attempt.err.message}`
            : '领取下一张失败',
        );
        return;
      }
      const nextRes = attempt.res;
      const nextId = nextRes.item?.id ?? null;
      if (!isMounted() || seq !== navSeqRef.current) {
        if (nextId !== null && remaining === 0 && !isLeaseHeldFor(nextId)) {
          void api.releaseItem({ itemId: nextId, clientSessionId }).catch(() => {});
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
      adoptLease(nextId, nextRes.item);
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
    adoptLease,
    advanceToNextAvailable,
    canvasReady,
    clearRetainedSnapshot,
    clientSessionId,
    datasetId,
    draftAccess,
    handleSubmitError,
    isDirty,
    isLeaseHeldFor,
    isMounted,
    lockedByOther,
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
