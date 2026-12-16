import { useCallback } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { NavigateFunction } from 'react-router-dom';
import { ApiError, api } from '../../../../api/client';
import type { DatasetItem } from '../../../../api/types';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';
import type { AnnotationMutations } from './useAnnotationMutations';
import type { WorkbenchNavigation } from './useWorkbenchNavigation';

/** Header-level actions: tab/force takeover, leave navigation, submit review, request changes. */
export function useWorkbenchHeaderActions({
  state,
  refs,
  activeItem,
  datasetId,
  clientSessionId,
  isDirty,
  autoSave,
  lockedByOther,
  navigate,
  qc,
  patchItemInCache,
  submitMut,
  reviewMut,
  releaseMut,
  handleSubmitError,
  navigation,
  notify,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  activeItem: DatasetItem | undefined;
  datasetId: string;
  clientSessionId: string;
  isDirty: boolean;
  autoSave: boolean;
  lockedByOther: boolean;
  navigate: NavigateFunction;
  qc: QueryClient;
  patchItemInCache: (item: DatasetItem) => void;
  submitMut: AnnotationMutations['submitMut'];
  reviewMut: AnnotationMutations['reviewMut'];
  releaseMut: AnnotationMutations['releaseMut'];
  handleSubmitError: (err: unknown, intent: 'draft' | 'review' | 'approve') => boolean;
  navigation: Pick<
    WorkbenchNavigation,
    'saveDraftNow' | 'releaseCurrentIfClean' | 'advanceToNextAvailable'
  >;
  notify: (msg: string) => void;
}) {
  const { setLockState } = state;
  const { saveDraftNow, releaseCurrentIfClean, advanceToNextAvailable } = navigation;

  const leaveTo = useCallback(
    async (path: string) => {
      if (isDirty && autoSave && activeItem && !lockedByOther) {
        const ok = await saveDraftNow(false);
        if (!ok) return;
      } else if (activeItem) {
        await releaseCurrentIfClean(activeItem.id);
      }
      navigate(path);
    },
    [activeItem, autoSave, isDirty, lockedByOther, navigate, releaseCurrentIfClean, saveDraftNow],
  );

  const takeoverSameTab = useCallback(async () => {
    if (!activeItem) return;
    try {
      const res = await api.claimItem(activeItem.id, clientSessionId, true);
      refs.intentionallyReleasedRef.current.delete(activeItem.id);
      refs.hasLeaseRef.current = true;
      refs.claimedItemIdRef.current = activeItem.id;
      if (res.item) {
        if (!isDirty) {
          refs.loadedVersionRef.current = res.item.annotation_version;
        }
        patchItemInCache(res.item);
      }
      setLockState(null);
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      notify('已在当前标签页接管编辑权');
    } catch {
      notify('接管失败');
    }
  }, [
    activeItem,
    clientSessionId,
    datasetId,
    isDirty,
    notify,
    patchItemInCache,
    qc,
    refs.claimedItemIdRef,
    refs.hasLeaseRef,
    refs.intentionallyReleasedRef,
    refs.loadedVersionRef,
    setLockState,
  ]);

  const forceTakeover = useCallback(async () => {
    if (!activeItem) return;
    try {
      await releaseMut.mutateAsync({ id: activeItem.id, force: true });
    } catch (err) {
      notify(err instanceof Error && err.message ? `强制接管失败：${err.message}` : '强制接管失败');
      return;
    }
    let res: Awaited<ReturnType<typeof api.claimItem>> | null = null;
    try {
      res = await api.claimItem(activeItem.id, clientSessionId);
    } catch (err) {
      refs.hasLeaseRef.current = false;
      refs.claimedItemIdRef.current = null;
      if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
        setLockState({
          owner: String(err.data?.lock_owner || ''),
          sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
          expiresAt: Number(err.data?.lock_expires_at || 0),
        });
      }
      notify(err instanceof Error && err.message ? `强制接管失败：${err.message}` : '强制接管失败');
      return;
    }
    if (!res) {
      notify('强制接管失败');
      return;
    }
    refs.intentionallyReleasedRef.current.delete(activeItem.id);
    refs.hasLeaseRef.current = true;
    refs.claimedItemIdRef.current = activeItem.id;
    if (res.item) {
      if (!isDirty) {
        refs.loadedVersionRef.current = res.item.annotation_version;
      }
      patchItemInCache(res.item);
    }
    setLockState(null);
    qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
  }, [
    activeItem,
    clientSessionId,
    datasetId,
    isDirty,
    notify,
    patchItemInCache,
    qc,
    refs.claimedItemIdRef,
    refs.hasLeaseRef,
    refs.intentionallyReleasedRef,
    refs.loadedVersionRef,
    releaseMut,
    setLockState,
  ]);

  const submitForReview = useCallback(async () => {
    const filter = state.statusFilter;
    // Keep the last canvas snapshot until the next item is adopted only when the submitted item
    // will leave the active filtered queue.
    const leavingFilter = Boolean(activeItem && filter && filter !== 'in_review');
    try {
      const res = await submitMut.mutateAsync({
        asDraft: false,
        autoApprove: false,
        keepLock: false,
        preserveRetained: leavingFilter,
        seq: refs.editSeqRef.current,
      });
      notify('已提交审核');
      const nextStatus = res.item?.status ?? 'in_review';
      if (activeItem && filter && filter !== nextStatus) {
        // The submitted item just left the active filtered queue; advance within it instead of
        // leaving `selectedId` pointing at an item the next poll will drop.
        await advanceToNextAvailable(activeItem.id, filter);
      }
    } catch (err) {
      if (!handleSubmitError(err, 'review')) notify('提交审核失败');
    }
  }, [
    activeItem,
    advanceToNextAvailable,
    handleSubmitError,
    notify,
    refs.editSeqRef,
    state.statusFilter,
    submitMut,
  ]);

  const markNeedsChanges = useCallback(async () => {
    const filter = state.statusFilter;
    const leavingFilter = Boolean(activeItem && filter && filter !== 'rejected');
    try {
      const res = await reviewMut.mutateAsync({ decision: 'rejected', preserveRetained: leavingFilter });
      notify('已标记为需修改');
      const nextStatus = res.item?.status ?? 'rejected';
      if (activeItem && filter && filter !== nextStatus) {
        // Rejected items leave e.g. the in_review queue; advance within the current queue.
        await advanceToNextAvailable(activeItem.id, filter);
      }
    } catch (err) {
      if (!handleSubmitError(err, 'review')) notify('标记需修改失败');
    }
  }, [
    activeItem,
    advanceToNextAvailable,
    handleSubmitError,
    notify,
    reviewMut,
    state.statusFilter,
  ]);

  return { leaveTo, takeoverSameTab, forceTakeover, submitForReview, markNeedsChanges };
}

export type WorkbenchHeaderActions = ReturnType<typeof useWorkbenchHeaderActions>;
