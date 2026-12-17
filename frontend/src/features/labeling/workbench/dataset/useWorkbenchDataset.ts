import { useCallback, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../../../api/client';
import type { DatasetClassSpec, DatasetItem } from '../../../../api/types';
import type { WorkbenchState } from '../session';
import { patchWorkbenchClassesInCache, patchWorkbenchItemInCache } from './cache';
import { PAGE_SIZE } from './constants';
import { workbenchItemsQueryKey } from './queryKey';

/**
 * Read-only workbench dataset list: query, pagination/filter, page item lookup, cache patching and
 * class label lookup. Retained snapshots, lease state, selection and navigation live elsewhere.
 */
export function useWorkbenchDataset({
  state,
  datasetId,
  clientSessionId,
  qc,
}: {
  state: Pick<WorkbenchState, 'statusFilter' | 'setStatusFilter' | 'pageOffset' | 'setPageOffset' | 'selectedId'>;
  datasetId: string;
  clientSessionId: string;
  qc: QueryClient;
}) {
  const { statusFilter, pageOffset, selectedId, setPageOffset } = state;

  const itemsQ = useQuery({
    queryKey: workbenchItemsQueryKey(datasetId, statusFilter, pageOffset, clientSessionId),
    queryFn: ({ signal }) =>
      api.datasetItems({
        datasetId,
        status: statusFilter,
        offset: pageOffset,
        limit: PAGE_SIZE,
        signal,
        availableOnly: true,
        clientSessionId,
      }),
    enabled: Boolean(datasetId),
    refetchInterval: 6000,
    refetchIntervalInBackground: false,
  });

  const dataset = itemsQ.data?.dataset;
  const items = itemsQ.data?.items || [];
  const isSeg = dataset?.task_type === 'seg';
  const totalMatched = itemsQ.data?.total_matched ?? 0;
  const hasItemsPage = Boolean(itemsQ.data);

  const currentIdx = useMemo(() => items.findIndex((i) => i.id === selectedId), [items, selectedId]);
  const pageActiveItem = currentIdx >= 0 ? items[currentIdx] : undefined;

  // A page can shrink (items deleted / triaged elsewhere) while it is open.
  useEffect(() => {
    if (!hasItemsPage || pageOffset === 0) return;
    if (items.length === 0 && totalMatched > 0) {
      setPageOffset(Math.max(0, Math.floor((totalMatched - 1) / PAGE_SIZE) * PAGE_SIZE));
    }
  }, [hasItemsPage, items.length, pageOffset, setPageOffset, totalMatched]);

  const patchItemInCache = useCallback(
    (item: DatasetItem) => {
      patchWorkbenchItemInCache(qc, { datasetId, statusFilter, pageOffset, clientSessionId }, item);
    },
    [clientSessionId, datasetId, pageOffset, qc, statusFilter],
  );

  const patchClassesInCache = useCallback(
    (classes: DatasetClassSpec[], classesVersion?: number) => {
      patchWorkbenchClassesInCache(
        qc,
        { datasetId, statusFilter, pageOffset, clientSessionId },
        classes,
        classesVersion,
      );
    },
    [clientSessionId, datasetId, pageOffset, qc, statusFilter],
  );

  const clsLabelOf = useCallback(
    (id: number) => {
      const c = dataset?.classes.find((x) => x.id === id);
      return c?.label || c?.name || `类别 ${id}`;
    },
    [dataset],
  );

  return {
    dataset,
    items,
    isSeg,
    totalMatched,
    hasItemsPage,
    currentIdx,
    pageActiveItem,
    patchItemInCache,
    patchClassesInCache,
    clsLabelOf,
  };
}

export type WorkbenchDataset = ReturnType<typeof useWorkbenchDataset>;
