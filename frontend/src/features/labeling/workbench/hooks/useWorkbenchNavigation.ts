import { useCallback, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, api } from '../../../../api/client';
import type { DatasetItem } from '../../../../api/types';
import { PAGE_SIZE, workbenchItemsQueryKey } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';
import type { AnnotationMutations } from './useAnnotationMutations';

type ClaimResult = { ok: true; item: DatasetItem };
type ClaimAttempt = { ok: true; res: ClaimResult } | { ok: false; err: unknown };
type NextClaimResult = { ok: boolean; empty: boolean; item: DatasetItem | null };
type NextClaimAttempt = { ok: true; res: NextClaimResult } | { ok: false; err: unknown };
type ClaimOutcome = 'ok' | 'conflict' | 'error' | 'stale';

interface SharedWaiter<T> {
  promise: Promise<T>;
  done: () => number;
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
    pendingPageSelectRef,
  } = refs;
  const navSeqRef = useRef(0);
  const claimPromisesRef = useRef<Map<number, Promise<ClaimAttempt>>>(new Map());
  const claimWaitersRef = useRef<Map<number, number>>(new Map());
  const nextClaimPromisesRef = useRef<Map<string, Promise<NextClaimAttempt>>>(new Map());
  const nextClaimWaitersRef = useRef<Map<string, number>>(new Map());

  const acquireClaim = useCallback((targetId: number): SharedWaiter<ClaimAttempt> => {
    let promise = claimPromisesRef.current.get(targetId);
    if (!promise) {
      let tracked: Promise<ClaimAttempt> | null = null;
      const request = (async (): Promise<ClaimAttempt> => {
        try {
          return { ok: true, res: await api.claimItem(targetId, clientSessionId) };
        } catch (err) {
          return { ok: false, err };
        } finally {
          if (claimPromisesRef.current.get(targetId) === tracked) {
            claimPromisesRef.current.delete(targetId);
          }
        }
      })();
      tracked = request;
      claimPromisesRef.current.set(targetId, request);
      promise = request;
    }
    const shared = promise;
    const nextWaiters = (claimWaitersRef.current.get(targetId) ?? 0) + 1;
    claimWaitersRef.current.set(targetId, nextWaiters);
    return {
      promise: shared,
      done: () => {
        const remaining = (claimWaitersRef.current.get(targetId) ?? 1) - 1;
        if (remaining > 0) claimWaitersRef.current.set(targetId, remaining);
        else claimWaitersRef.current.delete(targetId);
        return remaining;
      },
    };
  }, [clientSessionId]);

  const acquireNextClaim = useCallback(
    (excludeItemId?: number): SharedWaiter<NextClaimAttempt> => {
      const key = `${datasetId}:${excludeItemId ?? ''}`;
      let promise = nextClaimPromisesRef.current.get(key);
      if (!promise) {
        let tracked: Promise<NextClaimAttempt> | null = null;
        const request = (async (): Promise<NextClaimAttempt> => {
          try {
            return {
              ok: true,
              res: await api.claimNextItem(datasetId, clientSessionId, excludeItemId),
            };
          } catch (err) {
            return { ok: false, err };
          } finally {
            if (nextClaimPromisesRef.current.get(key) === tracked) {
              nextClaimPromisesRef.current.delete(key);
            }
          }
        })();
        tracked = request;
        nextClaimPromisesRef.current.set(key, request);
        promise = request;
      }
      const shared = promise;
      const nextWaiters = (nextClaimWaitersRef.current.get(key) ?? 0) + 1;
      nextClaimWaitersRef.current.set(key, nextWaiters);
      return {
        promise: shared,
        done: () => {
          const remaining = (nextClaimWaitersRef.current.get(key) ?? 1) - 1;
          if (remaining > 0) nextClaimWaitersRef.current.set(key, remaining);
          else nextClaimWaitersRef.current.delete(key);
          return remaining;
        },
      };
    },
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
          releaseLeaseForSwitch(null, null);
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
      pendingPageSelectRef.current = null;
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
      pendingPageSelectRef,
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
        if (res.items.length === 0) break;
        const probe = res.items[0];
        if (probe.id > afterId) {
          foundIndex = mid;
          foundId = probe.id;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      if (foundIndex < 0) return null;
      return { itemId: foundId, offset: Math.floor(foundIndex / PAGE_SIZE) * PAGE_SIZE };
    },
    [clientSessionId, datasetId],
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
        const outcome = await claimAndActivate(targetId, seq, 0, nextFilter);
        if (outcome !== 'ok' || seq !== navSeqRef.current) return;
        releaseLeaseForSwitch(targetId, activeItem?.id ?? null);
        return;
      }
      releaseLeaseForSwitch(null, activeItem?.id ?? null);
      clearRetainedSnapshot();
      setPendingLocateId(null);
      pendingPageSelectRef.current = null;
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
      pendingPageSelectRef,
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
    pendingPageSelectRef.current = null;
    notify(`已锁定空闲样本：${res.item.name}`);
    setPendingLocateId(claimedId);
    setSelectedId(res.item.id);
    await qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
  }, [
    acquireNextClaim,
    activeItem?.id,
    adoptClaimedLease,
    claimedItemIdRef,
    clientSessionId,
    datasetId,
    hasLeaseRef,
    isDirty,
    lockedByOther,
    mountedRef,
    notify,
    pendingPageSelectRef,
    qc,
    releaseLeaseForSwitch,
    saveDraftNow,
    setPendingLocateId,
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
      const waiter = acquireNextClaim(activeItem.id);
      const attempt = await waiter.promise;
      const remaining = waiter.done();
      if (!attempt.ok) {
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
        return;
      }
      if (nextRes.empty || !nextRes.item || nextId === null) {
        notify('暂无空闲待标图片');
        return;
      }
      releaseLeaseForSwitch(nextId, activeItem.id);
      adoptClaimedLease(nextId, nextRes.item);
      pendingPageSelectRef.current = null;
      setPendingLocateId(nextId);
      await qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      return;
    }

    const reviewFilter = statusFilter === 'in_review' ? 'in_review' : statusFilter || 'in_review';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let nextTarget: { itemId: number; offset: number } | null;
      try {
        nextTarget = await findNextAvailableAfter(activeItem.id, reviewFilter);
      } catch (err) {
        if (!mountedRef.current || seq !== navSeqRef.current) return;
        notify(err instanceof Error && err.message ? err.message : '加载审核列表失败');
        return;
      }
      if (!mountedRef.current || seq !== navSeqRef.current) return;
      if (!nextTarget) break;
      const outcome = await claimAndActivate(
        nextTarget.itemId,
        seq,
        nextTarget.offset,
        reviewFilter === statusFilter ? undefined : reviewFilter,
      );
      if (outcome === 'ok' || outcome === 'stale') return;
      if (outcome !== 'conflict') return;
    }
    if (!mountedRef.current || seq !== navSeqRef.current) return;
    clearRetainedSnapshot(activeItem.id);
    setSelectedId(null);
    setPendingLocateId(null);
    if (reviewFilter !== statusFilter) setStatusFilter(reviewFilter);
    qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
  }, [
    activeItem,
    acquireNextClaim,
    adoptClaimedLease,
    canvasReady,
    claimAndActivate,
    clearRetainedSnapshot,
    clientSessionId,
    claimedItemIdRef,
    datasetId,
    editSeqRef,
    findNextAvailableAfter,
    handleSubmitError,
    hasLeaseRef,
    isDirty,
    lockedByOther,
    mountedRef,
    notify,
    pendingPageSelectRef,
    qc,
    releaseLeaseForSwitch,
    reviewMut,
    setPendingLocateId,
    setSelectedId,
    setStatusFilter,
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
    hasPrevPage,
    hasNextPage,
  };
}

export type WorkbenchNavigation = ReturnType<typeof useWorkbenchNavigation>;
