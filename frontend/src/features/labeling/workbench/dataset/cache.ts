import type { QueryClient } from '@tanstack/react-query';
import type { DatasetItemsResponse } from '../../../../api/client';
import type { DatasetClassSpec, DatasetItem } from '../../../../api/types';
import { workbenchItemsQueryKey } from './queryKey';

/** Patch one item in the cached workbench page (does not touch retained session snapshots). */
export function patchWorkbenchItemInCache(
  qc: QueryClient,
  params: { datasetId: string; statusFilter: string; pageOffset: number; clientSessionId: string },
  item: DatasetItem,
) {
  qc.setQueryData(
    workbenchItemsQueryKey(params.datasetId, params.statusFilter, params.pageOffset, params.clientSessionId),
    (old: DatasetItemsResponse | undefined) =>
      old
        ? {
            ...old,
            items: old.items.map((it) => (it.id === item.id ? item : it)),
          }
        : old,
  );
}

/** Patch dataset classes metadata in the cached workbench page. */
export function patchWorkbenchClassesInCache(
  qc: QueryClient,
  params: { datasetId: string; statusFilter: string; pageOffset: number; clientSessionId: string },
  classes: DatasetClassSpec[],
  classesVersion?: number,
) {
  qc.setQueryData(
    workbenchItemsQueryKey(params.datasetId, params.statusFilter, params.pageOffset, params.clientSessionId),
    (old: DatasetItemsResponse | undefined) =>
      old
        ? {
            ...old,
            dataset: {
              ...old.dataset,
              classes,
              classes_version: classesVersion ?? old.dataset.classes_version,
            },
          }
        : old,
  );
}
