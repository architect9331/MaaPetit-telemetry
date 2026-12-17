import type { DatasetItem } from '../../../../api/types';
import {
  isItemLocked,
  isStatusConflict,
  isVersionConflict,
  lockConflictData,
} from '../../../../api/errors';
import type { ApiLockConflict } from '../../../../api/errors';

/**
 * Pure classification of annotation submit-side errors:
 *  - status_conflict: another session already reviewed the item; never offer overwrite.
 *  - version_conflict: server annotation changed under us; offer adopt/merge/overwrite.
 *  - item_locked: lease lost or held by another session.
 *  - other: network/server/unknown failure (caller shows a generic notice).
 */
export type SubmitErrorClassification =
  | { kind: 'status_conflict'; item: DatasetItem }
  | { kind: 'version_conflict'; item: DatasetItem; serverVersion: number }
  | { kind: 'item_locked'; lock: ApiLockConflict }
  | { kind: 'other' };

export function classifySubmitError(err: unknown): SubmitErrorClassification {
  if (isStatusConflict(err) && err.data?.item) {
    return { kind: 'status_conflict', item: err.data.item as DatasetItem };
  }
  if (isVersionConflict(err) && err.data?.item) {
    const item = err.data.item as DatasetItem;
    const serverVersion = Number(err.data.server_version ?? item.annotation_version ?? 0);
    return { kind: 'version_conflict', item, serverVersion };
  }
  if (isItemLocked(err)) {
    const lock = lockConflictData(err) ?? { owner: '', sameUserOtherTab: false, expiresAt: 0 };
    return { kind: 'item_locked', lock };
  }
  return { kind: 'other' };
}
