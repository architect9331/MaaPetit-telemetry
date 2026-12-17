import type { DatasetItem } from '../../../../api/types';
import type { ItemLeaseState } from '../types';

/** Shared lock-lease classification for item rows, badges and the active item. */
export function getItemLeaseState(
  item: Pick<DatasetItem, 'lock_owner' | 'lock_session_id' | 'lock_expires_at'>,
  meLogin: string,
  clientSessionId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): ItemLeaseState {
  const owner = item.lock_owner || '';
  const sid = item.lock_session_id || '';
  const active = Boolean(owner && item.lock_expires_at && item.lock_expires_at > nowSeconds);
  return {
    active,
    owner,
    otherUser: Boolean(active && owner !== meLogin),
    otherTab: Boolean(active && owner === meLogin && sid && sid !== clientSessionId),
  };
}

export const EMPTY_LEASE_STATE: ItemLeaseState = {
  active: false,
  owner: '',
  otherUser: false,
  otherTab: false,
};
