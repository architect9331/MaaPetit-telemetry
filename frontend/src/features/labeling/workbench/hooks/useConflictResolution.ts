import { useCallback } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError, api } from '../../../../api/client';
import { mergeBoxes, mergePolygons } from '../../labelHelpers';
import { draftFromItem } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';
import type { AnnotationMutations } from './useAnnotationMutations';

/** 409 version_conflict resolution: adopt server, smart merge (draft/review), merge-to-canvas, overwrite. */
export function useConflictResolution({
  state,
  refs,
  isSeg,
  clientSessionId,
  qc,
  patchItemInCache,
  submitMut,
  handleSubmitError,
  notify,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  isSeg: boolean;
  clientSessionId: string;
  qc: QueryClient;
  patchItemInCache: (item: Parameters<typeof draftFromItem>[0]) => void;
  submitMut: AnnotationMutations['submitMut'];
  handleSubmitError: (err: unknown, intent: 'draft' | 'review' | 'approve') => boolean;
  notify: (msg: string) => void;
}) {
  const {
    conflictModal,
    setConflictModal,
    draft,
    setDraft,
    setUndoStack,
    setRedoStack,
    setIsDirty,
    setLockState,
  } = state;
  const {
    draftRef,
    loadedVersionRef,
    loadedItemRef,
    editSeqRef,
    savedSeqRef,
    ackedSeqRef,
    hasLeaseRef,
    claimedItemIdRef,
  } = refs;

  const adoptLatest = useCallback(() => {
    if (!conflictModal) return;
    const srv = conflictModal.serverItem;
    const nextDraft = draftFromItem(srv);
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    loadedVersionRef.current = conflictModal.serverVersion;
    setUndoStack([]);
    setRedoStack([]);
    editSeqRef.current = 0;
    savedSeqRef.current = 0;
    ackedSeqRef.current = 0;
    setIsDirty(false);
    setConflictModal(null);
    qc.invalidateQueries({ queryKey: ['dataset-items', srv.dataset_id] });
    notify(`已切换为服务端最新版本 v${conflictModal.serverVersion}`);
  }, [
    ackedSeqRef,
    conflictModal,
    draftRef,
    editSeqRef,
    loadedVersionRef,
    notify,
    qc,
    savedSeqRef,
    setConflictModal,
    setDraft,
    setIsDirty,
    setRedoStack,
    setUndoStack,
  ]);

  const mergeAndSave = useCallback(async () => {
    if (!conflictModal) return;
    if (conflictModal.serverVersion === conflictModal.baseVersion) {
      notify('样本状态已变更，请采用最新版本后重新操作');
      return;
    }
    const srv = conflictModal.serverItem;
    const mergedBoxes = isSeg ? [] : mergeBoxes(srv.boxes, draft.boxes);
    const mergedPolys = isSeg ? mergePolygons(srv.polygons, draft.polygons) : [];
    try {
      await submitMut.mutateAsync({
        itemId: srv.id,
        boxes: mergedBoxes,
        polygons: mergedPolys,
        asDraft: conflictModal.intent === 'draft',
        autoApprove: false,
        keepLock: conflictModal.intent === 'draft',
        baseVersion: conflictModal.serverVersion,
        seq: editSeqRef.current,
      });
      const mergedDraft = { boxes: mergedBoxes, polygons: mergedPolys };
      draftRef.current = mergedDraft;
      setDraft(mergedDraft);
      setConflictModal(null);
      notify('已智能合并并保存为新版本');
    } catch (err) {
      if (!handleSubmitError(err, conflictModal.intent)) notify('合并保存失败');
    }
  }, [
    conflictModal,
    draft.boxes,
    draft.polygons,
    draftRef,
    editSeqRef,
    handleSubmitError,
    isSeg,
    notify,
    setConflictModal,
    setDraft,
    submitMut,
  ]);

  const mergeToCanvas = useCallback(async () => {
    if (!conflictModal) return;
    if (conflictModal.serverVersion === conflictModal.baseVersion) {
      notify('样本状态已变更，请采用最新版本后重新操作');
      return;
    }
    const srv = conflictModal.serverItem;
    const mergedBoxes = isSeg ? [] : mergeBoxes(srv.boxes, draft.boxes);
    const mergedPolys = isSeg ? mergePolygons(srv.polygons, draft.polygons) : [];
    // Never auto-approve a machine merge: load the union into the canvas so a human can inspect
    // it and confirm with the normal "通过" action.
    const mergedDraft = { boxes: mergedBoxes, polygons: mergedPolys };
    draftRef.current = mergedDraft;
    setDraft(mergedDraft);
    loadedVersionRef.current = conflictModal.serverVersion;
    loadedItemRef.current = { id: srv.id, ver: srv.annotation_version ?? conflictModal.serverVersion };
    setUndoStack([]);
    setRedoStack([]);
    editSeqRef.current = 1;
    savedSeqRef.current = 0;
    ackedSeqRef.current = 0;
    setIsDirty(true);
    setConflictModal(null);
    qc.invalidateQueries({ queryKey: ['dataset-items', srv.dataset_id] });
    // Re-acquire our lease so the follow-up "通过" submit does not fail with item_locked because
    // the conflict left the item owned by another session.
    try {
      const claimed = await api.claimItem(srv.id, clientSessionId);
      hasLeaseRef.current = true;
      claimedItemIdRef.current = srv.id;
      setLockState(null);
      if (claimed.item) patchItemInCache(claimed.item);
      notify('已合并到画布，请检查后点击「通过」提交');
    } catch (err) {
      hasLeaseRef.current = false;
      claimedItemIdRef.current = null;
      if (err instanceof ApiError && err.status === 409 && err.data?.error === 'item_locked') {
        setLockState({
          owner: String(err.data?.lock_owner || ''),
          sameUserOtherTab: Boolean(err.data?.same_user_other_tab),
          expiresAt: Number(err.data?.lock_expires_at || 0),
        });
        notify('已合并到画布，但编辑锁当前被占用，请先取得锁再点击「通过」');
      } else {
        notify('已合并到画布，请检查后点击「通过」提交');
      }
    }
  }, [
    ackedSeqRef,
    claimedItemIdRef,
    clientSessionId,
    conflictModal,
    draft.boxes,
    draft.polygons,
    draftRef,
    editSeqRef,
    hasLeaseRef,
    isSeg,
    loadedItemRef,
    loadedVersionRef,
    notify,
    patchItemInCache,
    qc,
    savedSeqRef,
    setConflictModal,
    setDraft,
    setIsDirty,
    setLockState,
    setRedoStack,
    setUndoStack,
  ]);

  const overwrite = useCallback(async () => {
    if (!conflictModal) return;
    if (conflictModal.serverVersion === conflictModal.baseVersion) {
      notify('样本状态已变更，请采用最新版本后重新操作');
      return;
    }
    try {
      await submitMut.mutateAsync({
        itemId: conflictModal.serverItem.id,
        asDraft: conflictModal.intent === 'draft',
        autoApprove: false,
        keepLock: conflictModal.intent === 'draft',
        forceOverwrite: true,
        seq: editSeqRef.current,
      });
      setConflictModal(null);
      notify('已覆盖保存（对方版本仍保留在历史记录）');
    } catch (err) {
      if (!handleSubmitError(err, conflictModal.intent)) notify('覆盖保存失败');
    }
  }, [conflictModal, editSeqRef, handleSubmitError, notify, setConflictModal, submitMut]);

  return {
    adoptLatest,
    mergeAndSave,
    mergeToCanvas,
    overwrite,
  };
}

export type ConflictResolution = ReturnType<typeof useConflictResolution>;
