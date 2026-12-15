import { useCallback } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../../../api/client';
import type { DatasetItem } from '../../../../api/types';
import { PAGE_SIZE } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';
import type { AnnotationMutations } from './useAnnotationMutations';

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
}) {
  const {
    statusFilter,
    setStatusFilter,
    pageOffset,
    setPageOffset,
    selectedId,
    setSelectedId,
    setPendingLocateId,
    setPendingSwitchId,
    setLockState,
  } = state;
  const {
    hasLeaseRef,
    claimedItemIdRef,
    editSeqRef,
    intentionallyReleasedRef,
    pendingPageSelectRef,
  } = refs;

  // Save & Image Navigation (LabelImg Auto Save + Unsaved Prompt + Lease Release)
  const saveDraftNow = useCallback(
    async (keepLock = true): Promise<boolean> => {
      // Saving a draft does not depend on the canvas being ready; blocking here would trap a
      // dirty draft whenever the image is still loading or failed.
      if (!activeItem || lockedByOther || submitMut.isPending) return false;
      try {
        await submitMut.mutateAsync({
          itemId: activeItem.id,
          asDraft: true,
          autoApprove: false,
          keepLock,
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
      if (hasLeaseRef.current) {
        hasLeaseRef.current = false;
        claimedItemIdRef.current = null;
        await api.releaseItem(itemId, clientSessionId).catch(() => {});
      }
    },
    [claimedItemIdRef, clientSessionId, hasLeaseRef],
  );

  const switchToItem = useCallback(
    async (targetId: number) => {
      if (targetId === selectedId) return;
      if (isDirty && activeItem && !lockedByOther) {
        if (autoSave) {
          const ok = await saveDraftNow(false);
          if (!ok) return;
          setSelectedId(targetId);
          return;
        }
        setPendingSwitchId(targetId);
        return;
      }
      if (activeItem) await releaseCurrentIfClean(activeItem.id);
      setSelectedId(targetId);
    },
    [
      activeItem,
      autoSave,
      isDirty,
      lockedByOther,
      releaseCurrentIfClean,
      saveDraftNow,
      selectedId,
      setPendingSwitchId,
      setSelectedId,
    ],
  );

  const handleStatusFilterChange = useCallback(
    async (nextFilter: string) => {
      if (nextFilter === statusFilter) return;
      if (isDirty && autoSave && activeItem && !lockedByOther) {
        const ok = await saveDraftNow(false);
        if (!ok) return;
      } else if (activeItem) {
        await releaseCurrentIfClean(activeItem.id);
      }
      setPageOffset(0);
      setStatusFilter(nextFilter);
    },
    [
      activeItem,
      autoSave,
      isDirty,
      lockedByOther,
      releaseCurrentIfClean,
      saveDraftNow,
      setPageOffset,
      setStatusFilter,
      statusFilter,
    ],
  );

  /** Move between pages of the item list, refusing to abandon unsaved work. */
  const changePage = useCallback(
    async (nextOffset: number, select: 'first' | 'last') => {
      if (nextOffset === pageOffset || nextOffset < 0) return;
      if (isDirty && activeItem && !lockedByOther) {
        if (!autoSave) {
          notify('当前有未保存修改，请先保存或放弃后再翻页');
          return;
        }
        const ok = await saveDraftNow(false);
        if (!ok) return;
      } else if (activeItem) {
        await releaseCurrentIfClean(activeItem.id);
      }
      pendingPageSelectRef.current = select;
      setPageOffset(nextOffset);
    },
    [
      activeItem,
      autoSave,
      isDirty,
      lockedByOther,
      notify,
      pageOffset,
      pendingPageSelectRef,
      releaseCurrentIfClean,
      saveDraftNow,
      setPageOffset,
    ],
  );

  const claimNextAndSelect = useCallback(async () => {
    if (!datasetId) return;
    if (isDirty && activeItem && !lockedByOther) {
      if (autoSave) {
        const ok = await saveDraftNow(false);
        if (!ok) return;
      } else {
        notify('当前有未保存修改，请先保存或放弃后再领取下一张');
        return;
      }
    } else if (activeItem) {
      await releaseCurrentIfClean(activeItem.id);
    }
    let res;
    try {
      res = await api.claimNextItem(datasetId, clientSessionId, activeItem?.id);
    } catch (err) {
      notify(err instanceof Error && err.message ? `领取空闲样本失败：${err.message}` : '领取空闲样本失败');
      return;
    }
    if (res.empty || !res.item) {
      notify('暂无空闲待标图片');
      return;
    }
    intentionallyReleasedRef.current.delete(res.item.id);
    hasLeaseRef.current = true;
    claimedItemIdRef.current = res.item.id;
    setLockState(null);
    await qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
    // The handed-over item may live on another page — locate it instead of stranding it.
    setPendingLocateId(res.item.id);
    notify(`已锁定空闲样本：${res.item.name}`);
  }, [
    activeItem,
    autoSave,
    claimedItemIdRef,
    clientSessionId,
    datasetId,
    hasLeaseRef,
    intentionallyReleasedRef,
    isDirty,
    lockedByOther,
    notify,
    qc,
    releaseCurrentIfClean,
    saveDraftNow,
    setLockState,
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
    if (hasNextPage) void changePage(pageOffset + PAGE_SIZE, 'first');
  }, [changePage, currentIdx, hasNextPage, items, pageOffset, switchToItem]);

  const verifyAndNext = useCallback(async () => {
    if (!activeItem || lockedByOther || !canvasReady || submitMut.isPending || reviewMut.isPending) return;
    try {
      if (activeItem.status === 'in_review' && !isDirty) {
        await reviewMut.mutateAsync({ itemId: activeItem.id, decision: 'approved' });
      } else {
        await submitMut.mutateAsync({
          itemId: activeItem.id,
          asDraft: false,
          autoApprove: true,
          keepLock: false,
          seq: editSeqRef.current,
        });
      }
      notify('已通过审核');
      const nextRes = await api.claimNextItem(datasetId, clientSessionId, activeItem.id).catch(() => null);
      if (nextRes && !nextRes.empty && nextRes.item) {
        hasLeaseRef.current = true;
        claimedItemIdRef.current = nextRes.item.id;
        setLockState(null);
        setPendingLocateId(nextRes.item.id);
      } else if (currentIdx >= 0 && currentIdx < items.length - 1) {
        setSelectedId(items[currentIdx + 1].id);
      } else if (hasNextPage) {
        // Last row of this page: carry on to the next page instead of dead-ending.
        pendingPageSelectRef.current = 'first';
        setPageOffset(pageOffset + PAGE_SIZE);
      }
    } catch (err) {
      if (!handleSubmitError(err, 'approve')) notify('提交失败');
    }
  }, [
    activeItem,
    canvasReady,
    claimedItemIdRef,
    clientSessionId,
    currentIdx,
    datasetId,
    editSeqRef,
    handleSubmitError,
    hasLeaseRef,
    hasNextPage,
    isDirty,
    items,
    lockedByOther,
    notify,
    pageOffset,
    pendingPageSelectRef,
    reviewMut,
    setLockState,
    setPageOffset,
    setPendingLocateId,
    setSelectedId,
    submitMut,
  ]);

  return {
    saveDraftNow,
    releaseCurrentIfClean,
    switchToItem,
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
