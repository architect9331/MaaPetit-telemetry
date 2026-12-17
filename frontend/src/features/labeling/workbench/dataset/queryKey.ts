/** Shared React Query key for the workbench item list. */
export function workbenchItemsQueryKey(
  datasetId: string,
  statusFilter: string,
  pageOffset: number,
  clientSessionId: string,
) {
  return ['dataset-items', datasetId, statusFilter, pageOffset, true, clientSessionId] as const;
}
