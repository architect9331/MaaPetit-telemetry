import { useCallback } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { NavigateFunction } from 'react-router-dom';
import { api } from '../../../../api/client';
import { isItemLocked, lockConflictData } from '../../../../api/errors';
import type { DatasetItem } from '../../../../api/types';
import type { AnnotationMutations, DraftAccess } from '../draft';
import type { WorkbenchLease, WorkbenchState } from '../session';
import type { WorkbenchNavigation } from './useWorkbenchNavigation';

/** Header-level actions: tab/force takeover, leave navigation, submit review, request changes. */
export function useWorkbenchHeaderActions({
  state,
  session,
  draftAccess,
  activeItem,
  datasetId,
  clientSessionId,
  isDirty,
  autoSave,
  lockedByOther,
  draftLockedByOther = lockedByOther,
  canReview = true,
  navigate,
  qc,
  submitMut,
  reviewMut,
  releaseMut,
  handleSubmitError,
  saveDraftNow,
  advanceToNextAvailable,
  notify,
}: {
  state: WorkbenchState;
  session: WorkbenchLease;
  draftAccess: DraftAccess;
  activeItem: DatasetItem | undefined;
  datasetId: string;
  clientSessionId: string;
  isDirty: boolean;
  autoSave: boolean;
  /** Annotation read-only state (lock/verification/status). Does not gate review actions. */
  lockedByOther: boolean;
  /** Actual other-lock that makes the dirty-draft guard inapplicable (defaults to lockedByOther). */
  draftLockedByOther?: boolean;
  /** Review actions are allowed for the current in_review item (lease held or safely reviewable). */
  canReview?: boolean;
  navigate: NavigateFunction;
  qc: QueryClient;
  submitMut: AnnotationMutations['submitMut'];
  reviewMut: AnnotationMutations['reviewMut'];
  releaseMut: AnnotationMutations['releaseMut'];
  handleSubmitError: (err: unknown, intent: 'draft' | 'review' | 'approve') => boolean;
  saveDraftNow: (keepLock?: boolean, preserveRetained?: boolean) => Promise<boolean>;
  advanceToNextAvailable: WorkbenchNavigation['advanceToNextAvailable'];
  notify: (msg: string) => void;
}) {
  const { releaseCurrentIfClean, adoptLease, clearLease, markLockedByOther } = session;

  const leaveTo = useCallback(
    async (path: string) => {
      if (isDirty && activeItem && !draftLockedByOther) {
        if (!autoSave) {
          // Match tab/filter/page/claim switching: never silently drop an unsaved draft.
          notify('当前有未保存修改，请先保存或放弃后再离开');
          return;
        }
        const ok = await saveDraftNow(false);
        if (!ok) return;
      } else if (activeItem) {
        await releaseCurrentIfClean(activeItem.id);
      }
      navigate(path);
    },
    [activeItem, autoSave, draftLockedByOther, isDirty, navigate, notify, releaseCurrentIfClean, saveDraftNow],
  );

  const takeoverSameTab = useCallback(async () => {
    if (!activeItem || activeItem.status === 'approved') return;
    try {
      const res = await api.claimItem({
        itemId: activeItem.id,
        clientSessionId,
        takeoverOwn: true,
      });
      adoptLease(activeItem.id, res.item, { version: !isDirty ? 'set' : null });
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      notify('已在当前标签页接管编辑权');
    } catch {
      notify('接管失败');
    }
  }, [activeItem, adoptLease, clientSessionId, datasetId, isDirty, notify, qc]);

  const forceTakeover = useCallback(async () => {
    if (!activeItem || activeItem.status === 'approved') return;
    try {
      await releaseMut.mutateAsync({ id: activeItem.id, force: true });
    } catch (err) {
      notify(err instanceof Error && err.message ? `强制接管失败：${err.message}` : '强制接管失败');
      return;
    }
    let res: Awaited<ReturnType<typeof api.claimItem>> | null = null;
    try {
      res = await api.claimItem({ itemId: activeItem.id, clientSessionId });
    } catch (err) {
      clearLease(activeItem.id);
      if (isItemLocked(err)) {
        const lock = lockConflictData(err);
        if (lock) markLockedByOther(lock, activeItem.id);
      }
      notify(err instanceof Error && err.message ? `强制接管失败：${err.message}` : '强制接管失败');
      return;
    }
    if (!res) {
      notify('强制接管失败');
      return;
    }
    adoptLease(activeItem.id, res.item, { version: !isDirty ? 'set' : null });
    qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
  }, [
    activeItem,
    adoptLease,
    clearLease,
    clientSessionId,
    datasetId,
    isDirty,
    markLockedByOther,
    notify,
    qc,
    releaseMut,
  ]);

  const submitForReview = useCallback(async () => {
    if (!activeItem || lockedByOther) return;
    if (activeItem.status === 'in_review' || activeItem.status === 'approved') return;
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
        seq: draftAccess.getEditSeq(),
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
    draftAccess,
    handleSubmitError,
    lockedByOther,
    notify,
    state.statusFilter,
    submitMut,
  ]);

  const markNeedsChanges = useCallback(async () => {
    if (!activeItem || activeItem.status !== 'in_review' || !canReview) return;
    if (reviewMut.isPending) return;
    const filter = state.statusFilter;
    const leavingFilter = Boolean(activeItem && filter && filter !== 'rejected');
    try {
      const res = await reviewMut.mutateAsync({
        itemId: activeItem.id,
        expectedStatus: activeItem.status,
        decision: 'rejected',
        preserveRetained: leavingFilter,
      });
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
    canReview,
    handleSubmitError,
    notify,
    reviewMut,
    state.statusFilter,
  ]);

  return { leaveTo, takeoverSameTab, forceTakeover, submitForReview, markNeedsChanges };
}

export type WorkbenchHeaderActions = ReturnType<typeof useWorkbenchHeaderActions>;
