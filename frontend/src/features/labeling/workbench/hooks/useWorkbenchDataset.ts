import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../../../api/client';
import type { DatasetItemsResponse } from '../../../../api/client';
import type { DatasetItem, MeResponse } from '../../../../api/types';
import { draftFromItem, PAGE_SIZE, workbenchItemsQueryKey } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';

/**
 * Item list query, deep-link page locate, selection, lock derivation, item->draft sync and class
 * lookup helpers shared by the YOLO and Seg workbench modes.
 */
export function useWorkbenchDataset({
  state,
  refs,
  datasetId,
  me,
  clientSessionId,
  notify,
  qc,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  datasetId: string;
  me: MeResponse;
  clientSessionId: string;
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
    pendingLocateId,
    setPendingLocateId,
    labelPicker,
    classesModalOpen,
    setClassEdits,
    setNewClassInput,
    setClassError,
    defaultClass,
    setDefaultClass,
    tool,
    setTwoClickAnchor,
    setDrawingPoly,
    setHoverHandle,
    setHoverVertex,
    setLabelPicker,
    setCanvasCursor,
    setDraft,
    setUndoStack,
    setRedoStack,
    setIsDirty,
    setSelectedIdx,
    setHoverIdx,
    setHiddenSet,
    setZoom,
    setPan,
  } = state;
  const isDirty = state.isDirty;
  const [retainedSnapshot, setRetainedSnapshotState] = useState<DatasetItem | null>(null);
  const didInitialSelectionRef = useRef(false);

  const itemsQ = useQuery({
    queryKey: workbenchItemsQueryKey(datasetId, statusFilter, pageOffset, clientSessionId),
    queryFn: ({ signal }) =>
      api.datasetItems(datasetId, '', statusFilter, '', pageOffset, PAGE_SIZE, signal, true, clientSessionId),
    enabled: Boolean(datasetId),
    refetchInterval: 6000,
    refetchIntervalInBackground: false,
  });

  const dataset = itemsQ.data?.dataset;
  const items = itemsQ.data?.items || [];
  const isSeg = dataset?.task_type === 'seg';
  const totalMatched = itemsQ.data?.total_matched ?? 0;
  const hasItemsPage = Boolean(itemsQ.data);

  // Kept in refs so the page-locate search below does not restart on every 6s poll.
  refs.pageIdsRef.current = new Set(items.map((i) => i.id));
  refs.totalMatchedRef.current = totalMatched;

  /**
   * Target item that must be shown but is not on the current page (a `?item=<id>` deep link past
   * page 1, or an item handed over by "claim next"). The API tops out at 120 items per request, so
   * the page holding it is located with a binary search over the list positions (ordered by id) and
   * we jump there, instead of silently falling back to the first row.
   *
   * While a locate is in flight, the auto-selection below holds off — otherwise it would bookmark
   * the first row of whatever page happened to be loaded.
   */
  useEffect(() => {
    if (pendingLocateId === null || !hasItemsPage) return;
    if (refs.pageIdsRef.current.has(pendingLocateId)) {
      setSelectedId(pendingLocateId);
      setPendingLocateId(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      let lo = 0;
      let hi = Math.max(0, refs.totalMatchedRef.current - 1);
      let found = -1;
      while (lo <= hi && !cancelled) {
        const mid = Math.floor((lo + hi) / 2);
        const res = await api.datasetItems(datasetId, '', statusFilter, '', mid, 1, undefined, true, clientSessionId).catch(() => null);
        if (cancelled) return;
        if (!res || res.items.length === 0) break;
        const probeId = res.items[0].id;
        if (probeId === pendingLocateId) {
          found = mid;
          break;
        }
        if (probeId < pendingLocateId) lo = mid + 1;
        else hi = mid - 1;
      }
      if (cancelled) return;
      const targetOffset = found >= 0 ? Math.floor(found / PAGE_SIZE) * PAGE_SIZE : -1;
      if (targetOffset >= 0 && targetOffset !== pageOffset) {
        setPageOffset(targetOffset);
        return;
      }
      if (targetOffset >= 0) {
        // The live position is on this page even if the cached page is stale. Select the claimed
        // target now; the active query will supply its payload when the refetch completes.
        setSelectedId(pendingLocateId);
        setPendingLocateId(null);
        return;
      }
      // Not in the *filtered* list at all. `claim-next` hands over a rejected / ai_draft / pending
      // / annotating sample, so a view filtered to e.g. `approved` or `in_review` can never show
      // it: dropping the target here would leave the server lease held by an invisible item and
      // the page stuck on someone else's row. Clear the filter and let the locate run again.
      if (statusFilter) {
        setStatusFilter('');
        return;
      }
      setPendingLocateId(null);
      notify('已锁定的样本不在当前列表中，请刷新后重试');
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
    refs.pageIdsRef,
    refs.totalMatchedRef,
    setPageOffset,
    setPendingLocateId,
    setSelectedId,
    setStatusFilter,
    statusFilter,
  ]);

  // Select once on initial load (or after deep-link location). Never replace a selected item
  // just because a later poll/filter result no longer contains it.
  useEffect(() => {
    if (didInitialSelectionRef.current || pendingLocateId !== null || !hasItemsPage) return;
    didInitialSelectionRef.current = true;
    if (selectedId !== null) return;
    const want = refs.pendingPageSelectRef.current;
    refs.pendingPageSelectRef.current = null;
    if (items.length > 0) {
      setSelectedId(want === 'last' ? items[items.length - 1].id : items[0].id);
    }
  }, [
    hasItemsPage,
    items,
    pendingLocateId,
    refs.pendingPageSelectRef,
    selectedId,
    setSelectedId,
  ]);

  // Keep the selected item's latest known snapshot, even if polling removes it from the page.
  useEffect(() => {
    if (selectedId === null) {
      setRetainedSnapshotState((prev) => (prev === null ? prev : null));
      return;
    }
    const found = items.find((item) => item.id === selectedId);
    if (found) {
      setRetainedSnapshotState((prev) => (prev === found ? prev : found));
    } else {
      setRetainedSnapshotState((prev) => (prev && prev.id !== selectedId ? null : prev));
    }
  }, [items, selectedId]);

  // A page can shrink (items deleted / triaged elsewhere) while it is open.
  useEffect(() => {
    if (!hasItemsPage || pageOffset === 0) return;
    if (items.length === 0 && totalMatched > 0) {
      setPageOffset(Math.max(0, Math.floor((totalMatched - 1) / PAGE_SIZE) * PAGE_SIZE));
    }
  }, [hasItemsPage, items.length, pageOffset, setPageOffset, totalMatched]);

  const currentIdx = useMemo(() => items.findIndex((i) => i.id === selectedId), [items, selectedId]);
  const pageActiveItem = currentIdx >= 0 ? items[currentIdx] : undefined;
  const retainedItem =
    selectedId !== null && !pageActiveItem && retainedSnapshot?.id === selectedId
      ? retainedSnapshot
      : undefined;
  const activeItem: DatasetItem | undefined = pageActiveItem ?? retainedItem;

  const lockedByOther = Boolean(
    state.lockState ||
      (activeItem?.lock_owner &&
        (activeItem.lock_owner !== me.login ||
          (activeItem.lock_session_id && activeItem.lock_session_id !== clientSessionId))),
  );
  const lockOwnerDisplay = state.lockState?.owner || activeItem?.lock_owner || '';
  const isSameUserOtherTab = Boolean(
    state.lockState?.sameUserOtherTab ||
      (activeItem?.lock_owner === me.login &&
        activeItem?.lock_session_id &&
        activeItem.lock_session_id !== clientSessionId),
  );
  const canvasReady = state.imgLoadState === 'ready';
  const editBlocked = lockedByOther || (activeItem !== undefined && !canvasReady);

  useEffect(() => {
    if (lockedByOther) {
      setTwoClickAnchor(null);
      setDrawingPoly([]);
      setHoverHandle(null);
      setHoverVertex(null);
      setLabelPicker(null);
      setCanvasCursor('default');
    } else {
      setCanvasCursor(tool === 'draw' ? 'crosshair' : 'default');
    }
  }, [
    lockedByOther,
    tool,
    setCanvasCursor,
    setDrawingPoly,
    setHoverHandle,
    setHoverVertex,
    setLabelPicker,
    setTwoClickAnchor,
  ]);

  // Scroll active file row into view smoothly
  useEffect(() => {
    if (selectedId === null) return;
    refs.fileBtnRefs.current[selectedId]?.scrollIntoView({ block: 'nearest' });
  }, [refs.fileBtnRefs, selectedId]);

  useEffect(() => {
    if (dataset?.classes && dataset.classes.length > 0) {
      if (!dataset.classes.some((c) => c.id === defaultClass)) {
        setDefaultClass(dataset.classes[0].id);
      }
    }
  }, [dataset, defaultClass, setDefaultClass]);

  // Sync item payload into workbench without losing viewport when same item updates cleanly
  useEffect(() => {
    if (!activeItem) return;
    const prev = refs.loadedItemRef.current;
    const isNewItem = !prev || prev.id !== activeItem.id;
    const versionChanged = Boolean(prev && prev.id === activeItem.id && prev.ver !== activeItem.annotation_version);

    if (isNewItem) {
      refs.loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
      refs.loadedVersionRef.current = activeItem.annotation_version || 0;
      setDraft(draftFromItem(activeItem));
      setUndoStack([]);
      setRedoStack([]);
      refs.editSeqRef.current = 0;
      refs.savedSeqRef.current = 0;
      refs.ackedSeqRef.current = 0;
      setIsDirty(false);
      setSelectedIdx(null);
      setHoverIdx(null);
      setHoverHandle(null);
      setHoverVertex(null);
      setHiddenSet(new Set());
      setTwoClickAnchor(null);
      setDrawingPoly([]);
      setLabelPicker(null);
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } else if (versionChanged && !isDirty) {
      refs.loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
      refs.loadedVersionRef.current = activeItem.annotation_version || 0;
      setDraft(draftFromItem(activeItem));
    } else if (versionChanged) {
      refs.loadedItemRef.current = { id: activeItem.id, ver: activeItem.annotation_version };
    }
  }, [
    activeItem,
    isDirty,
    refs.ackedSeqRef,
    refs.editSeqRef,
    refs.loadedItemRef,
    refs.loadedVersionRef,
    refs.savedSeqRef,
    setDraft,
    setDrawingPoly,
    setHiddenSet,
    setHoverHandle,
    setHoverIdx,
    setHoverVertex,
    setLabelPicker,
    setPan,
    setRedoStack,
    setSelectedIdx,
    setIsDirty,
    setTwoClickAnchor,
    setUndoStack,
    setZoom,
  ]);

  const patchItemInCache = useCallback(
    (item: DatasetItem) => {
      qc.setQueryData(
        workbenchItemsQueryKey(datasetId, statusFilter, pageOffset, clientSessionId),
        (old: DatasetItemsResponse | undefined) =>
          old
            ? {
                ...old,
                items: old.items.map((it) => (it.id === item.id ? item : it)),
              }
            : old,
      );
      setRetainedSnapshotState((prev) => (prev?.id === item.id ? item : prev));
    },
    [clientSessionId, datasetId, pageOffset, qc, statusFilter],
  );
  refs.patchItemInCacheRef.current = patchItemInCache;
  const setRetainedSnapshot = useCallback((item: DatasetItem) => setRetainedSnapshotState(item), []);
  const clearRetainedSnapshot = useCallback(
    (itemId?: number) =>
      setRetainedSnapshotState((prev) =>
        itemId === undefined || prev?.id === itemId ? null : prev,
      ),
    [],
  );

  const clsLabelOf = useCallback(
    (id: number) => {
      const c = dataset?.classes.find((x) => x.id === id);
      return c?.label || c?.name || `类别 ${id}`;
    },
    [dataset],
  );

  useEffect(() => {
    if (labelPicker) {
      window.setTimeout(() => refs.pickerInputRef.current?.focus(), 16);
    }
  }, [labelPicker, refs.pickerInputRef]);

  useEffect(() => {
    if (classesModalOpen && dataset) {
      const next: Record<number, string> = {};
      dataset.classes.forEach((c) => {
        next[c.id] = c.label || c.name;
      });
      setClassEdits(next);
      setClassError('');
      setNewClassInput('');
    }
  }, [classesModalOpen, dataset, setClassEdits, setClassError, setNewClassInput]);

  return {
    dataset,
    items,
    isSeg,
    totalMatched,
    hasItemsPage,
    currentIdx,
    activeItem,
    retainedItem,
    retainedSnapshot,
    setRetainedSnapshot,
    clearRetainedSnapshot,
    lockedByOther,
    lockOwnerDisplay,
    isSameUserOtherTab,
    canvasReady,
    editBlocked,
    patchItemInCache,
    clsLabelOf,
  };
}

export type WorkbenchDataset = ReturnType<typeof useWorkbenchDataset>;
