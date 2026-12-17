import type { DatasetItem } from '../../../../api/types';
import type { ItemLeaseState } from '../types';
import { isStatusBlocked } from './leaseMachine';
import type { LeasePhase } from './leaseMachine';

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

/** Why annotation editing is disabled. Review-only/presentation logic reads these reasons too. */
export type AnnotationReadOnlyReason = 'lockedByOther' | 'status' | 'retained' | 'released';

export interface AnnotationReadOnlyInfo {
  readOnly: boolean;
  statusBlocked: boolean;
  reasons: AnnotationReadOnlyReason[];
}

/**
 * Single source of truth for annotation editability. A locked/other-tab item, a retained snapshot
 * whose lease is unverified, a released lease (including heartbeat invalidation) and an in_review /
 * approved status all force the annotation surface read-only. Review actions are intentionally not
 * derived from this helper: an in_review item is annotation-read-only while still reviewable.
 */
export interface ReviewReadinessInfo {
  canReview: boolean;
  blocked: boolean;
}

/**
 * Single source of truth for review-action availability. An in_review item is reviewable only
 * with a ready canvas, no other-lock, a trusted lease (held or safely released handoff), no
 * unverified retained snapshot and no pending revalidation. Annotation editability is separate.
 */
export function getReviewReadiness({
  status,
  canvasReady,
  lockedByOther,
  retainedReadOnly,
  leaseState,
  needsRevalidation,
  leaseInvalid = false,
}: {
  status: string | undefined;
  canvasReady: boolean;
  lockedByOther: boolean;
  retainedReadOnly: boolean;
  leaseState: LeasePhase;
  needsRevalidation: boolean;
  leaseInvalid?: boolean;
}): ReviewReadinessInfo {
  const isInReview = status === 'in_review';
  const leaseReady = leaseState === 'leased' || leaseState === 'released';
  const blocked =
    lockedByOther ||
    retainedReadOnly ||
    leaseState === 'claiming' ||
    leaseState === 'verifying' ||
    !leaseReady ||
    needsRevalidation ||
    leaseInvalid;
  return { canReview: isInReview && canvasReady && !blocked, blocked };
}

export function getAnnotationReadOnlyInfo({
  status,
  lockedByOther,
  retainedReadOnly,
  leaseState,
}: {
  status: string | undefined;
  lockedByOther: boolean;
  retainedReadOnly: boolean;
  leaseState: LeasePhase;
}): AnnotationReadOnlyInfo {
  const statusBlocked = isStatusBlocked(status);
  const reasons: AnnotationReadOnlyReason[] = [];
  if (lockedByOther) reasons.push('lockedByOther');
  if (statusBlocked) reasons.push('status');
  if (retainedReadOnly) reasons.push('retained');
  if (leaseState === 'released') reasons.push('released');
  return { readOnly: reasons.length > 0, statusBlocked, reasons };
}
