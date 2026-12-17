import { useCallback, useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../../../api/client';
import { isItemLocked, lockConflictData } from '../../../../api/errors';
import { mergeBoxes, mergeBrushMasks, mergePolygons } from '../../labelHelpers';
import type { WorkbenchState } from '../session';
import type { WorkbenchLease } from '../session';
import type { DraftRuntime } from './runtime';
import { isDraftItemActive } from './runtime';
import { draftFromItem } from './state';
import type { AnnotationMutations } from './useAnnotationMutations';

/** 409 version_conflict resolution: adopt server, smart merge (draft/review), merge-to-canvas, overwrite. */
export function useConflictResolution({
  state,
  runtime,
  session,
  isSeg,
  clientSessionId,
  qc,
  submitMut,
  handleSubmitError,
  notify,
}: {
  state: WorkbenchState;
  runtime: DraftRuntime;
  session: WorkbenchLease;
  isSeg: boolean;
  clientSessionId: string;
  qc: QueryClient;
  submitMut: AnnotationMutations['submitMut'];
  handleSubmitError: (
    err: unknown,
    intent: 'draft' | 'review' | 'approve',
    itemId?: number,
  ) => boolean;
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
    setSelectedTarget,
    setHoverTarget,
    setHoverHandle,
    setHoverVertex,
    setHoverEdge,
    setHiddenKeys,
    setLockedKeys,
    setLabelPicker,
  } = state;
  const {
    draftRef,
    loadedVersionRef,
    loadedItemRef,
    editSeqRef,
    savedSeqRef,
    ackedSeqRef,
    latestSaveRef,
    activationEpochRef,
  } = runtime;
  const {
    adoptLease,
    clearLease,
    markLockedByOther,
    isActiveItem,
    isCurrentItem,
    isLeaseHeldFor,
    isMounted,
  } = session;

  const isItemStillCurrent = useCallback(
    (itemId: number, epoch?: number) => {
      if (epoch !== undefined && activationEpochRef.current !== epoch) return false;
      return isDraftItemActive(
        { latestSaveRef, loadedItemRef, activationEpochRef },
        { isActiveItem, isCurrentItem },
        itemId,
        epoch !== undefined ? { epoch } : undefined,
      );
    },
    [latestSaveRef, loadedItemRef, activationEpochRef, isActiveItem, isCurrentItem],
  );

  // A conflict modal opened on a previous activation of the same item must not remain open after
  // any activation change (including A->B and A->B->A). Capture the current epoch during render so
  // the effect re-runs when syncRenderSnapshot bumps the ref in the parent render.
  const renderActivationEpoch = activationEpochRef.current;
  useEffect(() => {
    if (
      conflictModal?.activationEpoch !== undefined &&
      conflictModal.activationEpoch !== renderActivationEpoch
    ) {
      setConflictModal(null);
    }
  }, [conflictModal, renderActivationEpoch, setConflictModal]);

  const clearRegionViewState = useCallback(() => {
    setSelectedTarget(null);
    setHoverTarget(null);
    setHoverHandle(null);
    setHoverVertex(null);
    setHoverEdge(null);
    setHiddenKeys(new Set());
    setLockedKeys(new Set());
    setLabelPicker(null);
  }, [
    setHiddenKeys,
    setHoverEdge,
    setHoverHandle,
    setHoverTarget,
    setHoverVertex,
    setLabelPicker,
    setLockedKeys,
    setSelectedTarget,
  ]);

  const adoptLatest = useCallback(() => {
    if (!conflictModal) return;
    const modalEpoch = conflictModal.activationEpoch;
    if (modalEpoch !== undefined && modalEpoch !== activationEpochRef.current) return;
    const srv = conflictModal.serverItem;
    if (!isItemStillCurrent(srv.id, modalEpoch)) return;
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
    clearRegionViewState();
    setConflictModal(null);
    qc.invalidateQueries({ queryKey: ['dataset-items', srv.dataset_id] });
    notify(`已切换为服务端最新版本 v${conflictModal.serverVersion}`);
  }, [
    ackedSeqRef,
    activationEpochRef,
    clearRegionViewState,
    conflictModal,
    draftRef,
    editSeqRef,
    isItemStillCurrent,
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
    if (
      conflictModal.activationEpoch !== undefined &&
      conflictModal.activationEpoch !== activationEpochRef.current
    ) {
      return;
    }
    if (conflictModal.serverVersion === conflictModal.baseVersion) {
      notify('样本状态已变更，请采用最新版本后重新操作');
      return;
    }
    const epoch = activationEpochRef.current;
    const srv = conflictModal.serverItem;
    const targetId = srv.id;
    if (!isItemStillCurrent(targetId, epoch)) return;
    const serverNormalized = draftFromItem(srv);
    const mergedBoxes = isSeg ? [] : mergeBoxes(srv.boxes, draft.boxes);
    const mergedPolys = isSeg ? mergePolygons(serverNormalized.polygons, draft.polygons) : [];
    const mergedBrushes = isSeg ? mergeBrushMasks(serverNormalized.brush_masks, draft.brush_masks) : [];
    try {
      await submitMut.mutateAsync({
        itemId: targetId,
        boxes: mergedBoxes,
        polygons: mergedPolys,
        ...(isSeg ? { brushMasks: mergedBrushes } : {}),
        asDraft: conflictModal.intent === 'draft',
        autoApprove: false,
        keepLock: conflictModal.intent === 'draft',
        baseVersion: conflictModal.serverVersion,
        seq: editSeqRef.current,
      });
      if (!isItemStillCurrent(targetId, epoch)) return;
      const mergedDraft = {
        boxes: mergedBoxes,
        polygons: mergedPolys,
        brush_masks: mergedBrushes,
      };
      draftRef.current = mergedDraft;
      setDraft(mergedDraft);
      clearRegionViewState();
      setConflictModal(null);
      notify('已智能合并并保存为新版本');
    } catch (err) {
      if (!handleSubmitError(err, conflictModal.intent, targetId)) {
        if (isItemStillCurrent(targetId, epoch)) notify('合并保存失败');
      }
    }
  }, [
    clearRegionViewState,
    conflictModal,
    draft.boxes,
    draft.brush_masks,
    draft.polygons,
    draftRef,
    editSeqRef,
    handleSubmitError,
    isItemStillCurrent,
    isSeg,
    notify,
    setConflictModal,
    setDraft,
    submitMut,
  ]);

  const mergeToCanvas = useCallback(async () => {
    if (!conflictModal) return;
    if (
      conflictModal.activationEpoch !== undefined &&
      conflictModal.activationEpoch !== activationEpochRef.current
    ) {
      return;
    }
    if (conflictModal.serverVersion === conflictModal.baseVersion) {
      notify('样本状态已变更，请采用最新版本后重新操作');
      return;
    }
    const epoch = activationEpochRef.current;
    const srv = conflictModal.serverItem;
    const targetId = srv.id;
    if (!isItemStillCurrent(targetId, epoch)) return;
    const serverNormalized = draftFromItem(srv);
    const mergedBoxes = isSeg ? [] : mergeBoxes(srv.boxes, draft.boxes);
    const mergedPolys = isSeg ? mergePolygons(serverNormalized.polygons, draft.polygons) : [];
    const mergedBrushes = isSeg ? mergeBrushMasks(serverNormalized.brush_masks, draft.brush_masks) : [];
    // Never auto-approve a machine merge: load the union into the canvas so a human can inspect
    // it and confirm with the normal "通过" action.
    const mergedDraft = {
      boxes: mergedBoxes,
      polygons: mergedPolys,
      brush_masks: mergedBrushes,
    };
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
    clearRegionViewState();
    setConflictModal(null);
    qc.invalidateQueries({ queryKey: ['dataset-items', srv.dataset_id] });
    // Re-acquire our lease so the follow-up "通过" submit does not fail with item_locked because
    // the conflict left the item owned by another session.
    try {
      const claimed = await api.claimItem({ itemId: targetId, clientSessionId });
      if (!isMounted() || !isItemStillCurrent(targetId, epoch)) {
        // The user switched items (or unmounted) while claiming: release the just-granted lease
        // instead of adopting it onto the new item.
        if (!isMounted() || !isLeaseHeldFor(targetId)) {
          void api.releaseItem({ itemId: targetId, clientSessionId }).catch(() => {});
        }
        return;
      }
      adoptLease(targetId, claimed.item);
      notify('已合并到画布，请检查后点击「通过」提交');
    } catch (err) {
      if (!isMounted() || !isItemStillCurrent(targetId, epoch)) return;
      clearLease(targetId);
      if (isItemLocked(err)) {
        const lock = lockConflictData(err);
        if (lock) markLockedByOther(lock, targetId);
        notify('已合并到画布，但编辑锁当前被占用，请先取得锁再点击「通过」');
      } else {
        notify('已合并到画布，请检查后点击「通过」提交');
      }
    }
  }, [
    ackedSeqRef,
    activationEpochRef,
    adoptLease,
    clearLease,
    clearRegionViewState,
    clientSessionId,
    conflictModal,
    draft.boxes,
    draft.brush_masks,
    draft.polygons,
    draftRef,
    editSeqRef,
    isItemStillCurrent,
    isLeaseHeldFor,
    isMounted,
    isSeg,
    loadedItemRef,
    loadedVersionRef,
    markLockedByOther,
    notify,
    qc,
    savedSeqRef,
    setConflictModal,
    setDraft,
    setIsDirty,
    setRedoStack,
    setUndoStack,
  ]);

  const overwrite = useCallback(async () => {
    if (!conflictModal) return;
    if (
      conflictModal.activationEpoch !== undefined &&
      conflictModal.activationEpoch !== activationEpochRef.current
    ) {
      return;
    }
    if (conflictModal.serverVersion === conflictModal.baseVersion) {
      notify('样本状态已变更，请采用最新版本后重新操作');
      return;
    }
    const epoch = activationEpochRef.current;
    const targetId = conflictModal.serverItem.id;
    if (!isItemStillCurrent(targetId, epoch)) return;
    try {
      await submitMut.mutateAsync({
        itemId: targetId,
        asDraft: conflictModal.intent === 'draft',
        autoApprove: false,
        keepLock: conflictModal.intent === 'draft',
        forceOverwrite: true,
        seq: editSeqRef.current,
      });
      if (!isItemStillCurrent(targetId, epoch)) return;
      setConflictModal(null);
      notify('已覆盖保存（对方版本仍保留在历史记录）');
    } catch (err) {
      if (!handleSubmitError(err, conflictModal.intent, targetId)) {
        if (isItemStillCurrent(targetId, epoch)) notify('覆盖保存失败');
      }
    }
  }, [
    activationEpochRef,
    conflictModal,
    editSeqRef,
    handleSubmitError,
    isItemStillCurrent,
    notify,
    setConflictModal,
    submitMut,
  ]);

  return {
    adoptLatest,
    mergeAndSave,
    mergeToCanvas,
    overwrite,
  };
}

export type ConflictResolution = ReturnType<typeof useConflictResolution>;
