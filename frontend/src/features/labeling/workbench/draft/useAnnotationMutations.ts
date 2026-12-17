import { useCallback } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../../../api/client';
import {
  apiErrorCode,
  isClassesVersionConflict,
} from '../../../../api/errors';
import type {
  BrushMask,
  DatasetClassSpec,
  DatasetInfo,
  DatasetItem,
  SegPolygon,
  YoloBox,
} from '../../../../api/types';
import type { WorkbenchState } from '../session';
import type { WorkbenchLease } from '../session';
import { getErrorScope, tagErrorScope } from './conflict';
import type { DraftRuntime } from './runtime';
import { validateBrushMasksForSave } from './rleCodec';
import { isDraftItemActive } from './runtime';
import { draftFromItem } from './state';

export function useAnnotationMutations({
  state,
  runtime,
  session,
  datasetId,
  activeItem,
  dataset,
  clientSessionId,
  isSeg,
  qc,
  notify,
  historyOpen,
  patchClassesInCache,
}: {
  state: WorkbenchState;
  runtime: DraftRuntime;
  session: WorkbenchLease;
  datasetId: string;
  activeItem: DatasetItem | undefined;
  dataset: DatasetInfo | undefined;
  draft: WorkbenchState['draft'];
  clientSessionId: string;
  isSeg: boolean;
  qc: QueryClient;
  notify: (msg: string) => void;
  historyOpen: boolean;
  patchClassesInCache: (classes: DatasetClassSpec[], classesVersion?: number) => void;
}) {
  const {
    setHistoryOpen,
    setDraft,
    setUndoStack,
    setRedoStack,
    setSelectedTarget,
    setHoverTarget,
    setHoverHandle,
    setHoverVertex,
    setHoverEdge,
    setHiddenKeys,
    setLockedKeys,
    setLabelPicker,
    setIsDirty,
    setClassError,
  } = state;
  const {
    draftRef,
    loadedVersionRef,
    loadedItemRef,
    savedSeqRef,
    ackedSeqRef,
    editSeqRef,
    latestSaveRef,
    activationEpochRef,
  } = runtime;
  const {
    clearRetainedSnapshot,
    patchItem,
    markIntentionalRelease,
    clearLease,
    markLeaseHeld,
    isActiveItem,
    isCurrentItem,
    isLeaseHeldFor,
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

  /**
   * True when a response from an earlier activation of the *same* item arrives after leaving
   * and returning (A->B->A). Such replies must be completely ignored rather than applying
   * item-scoped cleanup (which is still correct when the active item is a different item).
   */
  const isSameItemReactivation = useCallback(
    (itemId: number | undefined, epoch: number | undefined) =>
      itemId !== undefined &&
      epoch !== undefined &&
      activationEpochRef.current !== epoch &&
      latestSaveRef.current.itemId === itemId &&
      isActiveItem(itemId),
    [activationEpochRef, latestSaveRef, isActiveItem],
  );

  const historyQ = useQuery({
    queryKey: ['item-history', activeItem?.id],
    queryFn: () => api.annotationHistory(activeItem!.id),
    enabled: historyOpen && Boolean(activeItem),
  });

  const releaseMut = useMutation({
    mutationFn: (opts: { id: number; force?: boolean }) =>
      api.releaseItem({ itemId: opts.id, clientSessionId, force: Boolean(opts.force) }),
    onMutate: (vars) => ({
      itemId: vars.id,
      datasetId,
      clientSessionId,
      epoch: activationEpochRef.current,
    }),
    onSuccess: (_res, vars, context) => {
      if (isSameItemReactivation(vars.id, context?.epoch)) return;
      // Item-scoped cleanup always runs; only notify when this is still the active item.
      clearLease(vars.id);
      clearRetainedSnapshot(vars.id);
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      if (isItemStillCurrent(vars.id, context?.epoch)) notify('已解锁样本');
    },
    onError: (err, vars, context) => {
      tagErrorScope(err, {
        itemId: vars.id,
        datasetId,
        clientSessionId,
        epoch: context?.epoch,
      });
    },
  });

  const submitMut = useMutation({
    mutationFn: (opts: {
      itemId?: number;
      boxes?: YoloBox[];
      polygons?: SegPolygon[];
      brushMasks?: BrushMask[];
      asDraft?: boolean;
      autoApprove?: boolean;
      keepLock?: boolean;
      baseVersion?: number | null;
      forceOverwrite?: boolean;
      preserveRetained?: boolean;
      seq?: number;
    }) => {
      const currentDraft = draftRef.current;
      const brushMasks =
        opts.brushMasks ?? (dataset?.task_type === 'seg' ? currentDraft.brush_masks : undefined);
      const polygons =
        opts.polygons ?? (dataset?.task_type === 'seg' ? currentDraft.polygons : []);
      // Preflight brush/region limits before fetch; the backend still performs final validation.
      if (brushMasks !== undefined) validateBrushMasksForSave(brushMasks, { polygons });
      return api.submitAnnotation(opts.itemId ?? activeItem!.id, {
        boxes: opts.boxes ?? (dataset?.task_type === 'yolo' ? currentDraft.boxes : []),
        polygons,
        // Seg submit always sends the full brush list (including [] to clear); the server keeps
        // omitted/null as "preserve existing brushes" for older clients.
        brush_masks: brushMasks,
        as_draft: opts.asDraft,
        auto_approve: opts.autoApprove,
        base_version:
          opts.baseVersion === undefined ? loadedVersionRef.current : (opts.baseVersion ?? undefined),
        client_session_id: clientSessionId,
        keep_lock: Boolean(opts.keepLock),
        force_overwrite: Boolean(opts.forceOverwrite),
      });
    },
    onMutate: (opts) => ({
      itemId: opts.itemId ?? activeItem?.id,
      datasetId,
      clientSessionId,
      epoch: activationEpochRef.current,
    }),
    onSuccess: (res, vars, context) => {
      const itemId = res.item?.id ?? context?.itemId ?? vars.itemId ?? activeItem?.id;
      if (isSameItemReactivation(itemId, context?.epoch)) return;
      if (itemId !== undefined && isItemStillCurrent(itemId, context?.epoch)) {
        savedSeqRef.current = Math.max(savedSeqRef.current, vars.seq ?? editSeqRef.current);
        ackedSeqRef.current = Math.max(ackedSeqRef.current, savedSeqRef.current);
        if (editSeqRef.current <= savedSeqRef.current) setIsDirty(false);
        loadedVersionRef.current = res.version;
        if (res.item && loadedItemRef.current?.id === itemId) {
          loadedItemRef.current = { id: itemId, ver: res.item.annotation_version ?? res.version };
        }
        if (vars.asDraft && vars.keepLock) {
          markLeaseHeld(itemId);
        } else {
          clearLease(itemId);
        }
      }
      if (itemId !== undefined && !(vars.asDraft && vars.keepLock)) {
        markIntentionalRelease(itemId);
      }
      if (res.item) patchItem(res.item);
      if (!vars.preserveRetained) clearRetainedSnapshot(itemId);
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      qc.invalidateQueries({
        queryKey: ['item-history', vars.itemId ?? context?.itemId ?? activeItem?.id],
      });
    },
    onError: (err, vars, context) => {
      const itemId = context?.itemId ?? vars.itemId ?? activeItem?.id;
      if (itemId !== undefined) {
        tagErrorScope(err, {
          itemId,
          datasetId: context?.datasetId ?? datasetId,
          clientSessionId: context?.clientSessionId ?? clientSessionId,
          epoch: context?.epoch,
          seq: vars.seq,
        });
      }
    },
  });

  const reviewMut = useMutation({
    mutationFn: async (opts: {
      itemId?: number;
      expectedStatus?: DatasetItem['status'];
      decision: 'approved' | 'rejected';
      preserveRetained?: boolean;
    }) => {
      // Resolve the target at mutation start and never fall back to live state after an async
      // item switch. `markNeedsChanges` and verifyAndNext pass itemId explicitly; status is
      // derived from the call-site render and validated against the live item snapshot below.
      const callEpoch = activationEpochRef.current;
      const itemId = opts.itemId ?? activeItem?.id;
      const expectedStatus = opts.expectedStatus ?? activeItem?.status;
      const stale = (message: string): Error => {
        const err = new Error(message);
        if (itemId !== undefined) {
          tagErrorScope(err, {
            itemId,
            datasetId,
            clientSessionId,
            epoch: callEpoch,
          });
        }
        return err;
      };
      if (itemId === undefined) throw stale('审核目标样本不存在');
      if (expectedStatus !== 'in_review') throw stale('当前样本不在待审核状态');
      const live = latestSaveRef.current;
      if (
        activeItem?.id !== itemId ||
        live.itemId !== itemId ||
        live.status !== expectedStatus ||
        loadedItemRef.current?.id !== itemId ||
        !isItemStillCurrent(itemId, callEpoch)
      ) {
        throw stale('审核目标已切换或状态已变化');
      }
      // Review needs a usable lease context: either our lease is still held for this item, or
      // the item is the active intentionally-released review handoff. Never send while another
      // user/tab holds the lock or while retained/lease verification is unresolved.
      const leaseReady =
        session.leaseState === 'leased'
          ? isLeaseHeldFor(itemId)
          : session.leaseState === 'released' && isCurrentItem(itemId);
      if (
        !leaseReady ||
        session.lockedByOther ||
        session.retainedReadOnly ||
        session.needsRevalidation ||
        session.leaseInvalid
      ) {
        throw stale('审核租约不可用');
      }
      return api.reviewItem({
        itemId,
        decision: opts.decision,
        note: '',
        clientSessionId,
        baseVersion: loadedVersionRef.current,
        expectedStatus,
      });
    },
    onMutate: (opts) => ({
      itemId: opts.itemId ?? activeItem?.id,
      datasetId,
      clientSessionId,
      epoch: activationEpochRef.current,
    }),
    onSuccess: (res, vars, context) => {
      const releasedId = res.item?.id ?? context?.itemId ?? vars.itemId ?? activeItem?.id;
      if (isSameItemReactivation(releasedId, context?.epoch)) return;
      if (releasedId !== undefined) {
        markIntentionalRelease(releasedId);
      }
      if (releasedId !== undefined && isItemStillCurrent(releasedId, context?.epoch)) {
        savedSeqRef.current = editSeqRef.current;
        ackedSeqRef.current = editSeqRef.current;
        clearLease(releasedId);
      }
      if (res.item) patchItem(res.item);
      if (!vars.preserveRetained) clearRetainedSnapshot(releasedId);
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['item-history', releasedId] });
    },
    onError: (err, vars, context) => {
      const itemId = context?.itemId ?? vars.itemId ?? activeItem?.id;
      if (itemId !== undefined) {
        tagErrorScope(err, {
          itemId,
          datasetId: context?.datasetId ?? datasetId,
          clientSessionId: context?.clientSessionId ?? clientSessionId,
          epoch: context?.epoch,
        });
      }
    },
  });

  const rollbackMut = useMutation({
    mutationFn: async (ver: number) => {
      const callEpoch = activationEpochRef.current;
      const itemId = activeItem!.id;
      try {
        return await api.rollbackAnnotation({ itemId, version: ver, clientSessionId });
      } catch (err) {
        tagErrorScope(err, { itemId, datasetId, clientSessionId, epoch: callEpoch });
        throw err;
      }
    },
    onMutate: () => ({
      itemId: activeItem?.id,
      datasetId,
      clientSessionId,
      epoch: activationEpochRef.current,
    }),
    onSuccess: (res, _ver, context) => {
      const rolledId = res.item?.id ?? context?.itemId ?? activeItem?.id;
      if (isSameItemReactivation(rolledId, context?.epoch)) return;
      const current = rolledId !== undefined && isItemStillCurrent(rolledId, context?.epoch);
      if (current) {
        setHistoryOpen(false);
        editSeqRef.current = 0;
        savedSeqRef.current = 0;
        ackedSeqRef.current = 0;
        setIsDirty(false);
        clearLease(rolledId);
      }
      if (rolledId !== undefined) markIntentionalRelease(rolledId);
      if (res.item && current) {
        // The rollback response already carries the restored annotation as a new version. Sync
        // draft + the loaded-version cursor from it directly: only advancing loadedItemRef here
        // would make the refetch sync effect believe the version was unchanged and leave the
        // canvas showing pre-rollback shapes (the next save would then overwrite the rollback).
        const nextDraft = draftFromItem(res.item);
        draftRef.current = nextDraft;
        setDraft(nextDraft);
        setUndoStack([]);
        setRedoStack([]);
        setSelectedTarget(null);
        setHoverTarget(null);
        setHoverHandle(null);
        setHoverVertex(null);
        setHoverEdge(null);
        setHiddenKeys(new Set());
        setLockedKeys(new Set());
        setLabelPicker(null);
        loadedVersionRef.current = res.item.annotation_version;
        loadedItemRef.current = { id: res.item.id, ver: res.item.annotation_version };
        patchItem(res.item);
      }
      clearRetainedSnapshot(rolledId);
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      if (current) notify('已回滚至所选版本');
    },
    onError: (err: any, _ver, context) => {
      const tagged = getErrorScope(err);
      const itemId = context?.itemId ?? tagged?.itemId;
      const epoch = context?.epoch ?? tagged?.epoch;
      if (itemId !== undefined && !isItemStillCurrent(itemId, epoch)) return;
      notify(err?.message ? `回滚失败：${err.message}` : '回滚失败');
    },
  });

  const updateClassesMut = useMutation({
    mutationFn: (opts: { classes: DatasetClassSpec[]; baseClassesVersion?: number }) =>
      api.updateDatasetClasses(datasetId, opts.classes, opts.baseClassesVersion),
    onSuccess: (res) => {
      setClassError('');
      patchClassesInCache(res.dataset.classes, res.dataset.classes_version);
      qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      qc.invalidateQueries({ queryKey: ['datasets'] });
    },
    onError: (err: any) => {
      const code = apiErrorCode(err);
      const msg = String(err?.message || '');
      if (code === 'class_in_use' || msg.includes('class_in_use')) {
        setClassError('该标签已被标注使用，请先修改或删除对应标注');
      } else if (isClassesVersionConflict(err) || msg.includes('classes_version_conflict')) {
        setClassError('标签列表刚被他人更新，已自动刷新，请重新操作');
        qc.invalidateQueries({ queryKey: ['dataset-items', datasetId] });
      } else {
        setClassError(msg || '更新标签失败');
      }
    },
  });

  const createOrFindClass = useCallback(
    async (rawLabel: string): Promise<number | null> => {
      const trimmed = rawLabel.trim();
      if (!trimmed || !dataset) return null;
      const tryList = async (clsList: DatasetClassSpec[], baseVer?: number): Promise<number> => {
        const existing = clsList.find(
          (c) =>
            (c.label || '').trim().toLowerCase() === trimmed.toLowerCase() ||
            (c.name || '').trim().toLowerCase() === trimmed.toLowerCase(),
        );
        if (existing) return existing.id;
        const ids = clsList.map((c) => c.id);
        const nextId = isSeg ? Math.max(0, ...ids) + 1 : Math.max(-1, ...ids) + 1;
        const newCls: DatasetClassSpec = {
          id: nextId,
          name: trimmed,
          label: trimmed,
          color: [0, 113, 227, 160],
        };
        await updateClassesMut.mutateAsync({ classes: [...clsList, newCls], baseClassesVersion: baseVer });
        notify(`已新建标签「${trimmed}」`);
        return nextId;
      };

      try {
        return await tryList(dataset.classes, dataset.classes_version);
      } catch (err) {
        if (isClassesVersionConflict(err) && err.data?.dataset) {
          return await tryList(err.data.dataset.classes, err.data.classes_version);
        }
        throw err;
      }
    },
    [dataset, isSeg, notify, updateClassesMut],
  );

  return {
    historyQ,
    releaseMut,
    submitMut,
    reviewMut,
    rollbackMut,
    updateClassesMut,
    createOrFindClass,
  };
}

export type AnnotationMutations = ReturnType<typeof useAnnotationMutations>;
