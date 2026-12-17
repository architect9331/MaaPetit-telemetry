import { api } from '../../../../api/client';
import type { ClaimNextItemResponse } from '../../../../api/client';
import { PAGE_SIZE } from '../dataset';

export interface LocateItemResult {
  found: boolean;
  /** Offset of the page containing the target item (aligned to PAGE_SIZE). */
  offset: number | null;
  /** Zero-based index of the target in the filtered list, when known. */
  index: number | null;
  totalMatched: number;
}

/**
 * Locate the page containing an off-page / newly claimed item using the backend `locate_item_id`
 * contract (one request; no client-side probing or legacy payload aliases).
 */
export async function locateItemPage({
  datasetId,
  status,
  clientSessionId,
  targetId,
}: {
  datasetId: string;
  status: string;
  clientSessionId: string;
  targetId: number;
}): Promise<LocateItemResult> {
  const res = await api.datasetItems({
    datasetId,
    status,
    offset: 0,
    limit: PAGE_SIZE,
    availableOnly: true,
    clientSessionId,
    locateItemId: targetId,
  });
  const totalMatched = res.total_matched ?? 0;
  const info = res.locate;
  if (!info || typeof info !== 'object') {
    return { found: false, offset: null, index: null, totalMatched };
  }
  const index = typeof info.index === 'number' && info.index >= 0 ? info.index : null;
  const offset =
    typeof info.offset === 'number' && info.offset >= 0
      ? info.offset
      : index !== null
        ? Math.floor(index / PAGE_SIZE) * PAGE_SIZE
        : null;
  return {
    found: Boolean(info.found),
    offset,
    index,
    totalMatched: typeof info.total_matched === 'number' ? info.total_matched : totalMatched,
  };
}

/**
 * Atomically claim the next available item after `afterId` within a status queue (wraps at the
 * end). The backend chooses and locks the item in one transaction, so no client-side retry loop is
 * needed when another session claims in parallel.
 */
export async function claimNextAvailable({
  datasetId,
  clientSessionId,
  excludeItemId,
  status,
  afterId,
}: {
  datasetId: string;
  clientSessionId: string;
  excludeItemId?: number;
  status?: string;
  afterId?: number;
}): Promise<ClaimNextItemResponse> {
  return api.claimNextItem({
    datasetId,
    clientSessionId,
    excludeItemId,
    status,
    afterId,
  });
}
